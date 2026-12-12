use anyhow::{Context, Result, ensure};
use rustix::process::{Pid, Signal, kill_process_group};
use serde_json::{Value, json};
use std::{
    env,
    fs::File,
    os::unix::{fs::PermissionsExt, process::ExitStatusExt},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex},
};
use tm_core::LIMIT;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
};

pub fn executable(name: &str) -> Option<PathBuf> {
    let path = Path::new(name);
    let check = |p: &PathBuf| {
        p.metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    if name.contains('/') {
        return Some(path.to_path_buf()).filter(check);
    }
    env::split_paths(&env::var_os("PATH")?)
        .filter(|p| p.is_absolute())
        .map(|p| p.join(name))
        .find(check)
}
pub fn intercept(patterns: &[String], cmd: &str) -> Option<usize> {
    let normalized = cmd.split_whitespace().collect::<Vec<_>>().join(" ");
    patterns
        .iter()
        .position(|s| {
            let pattern = regex::escape(&s.split_whitespace().collect::<Vec<_>>().join(" "))
                .replace(r"\*", ".*")
                .replace(r"\?", ".");
            regex::Regex::new(&format!("^{pattern}$")).map_or(true, |r| r.is_match(&normalized))
        })
        .map(|i| i + 1)
}
pub fn check(patterns: &[String], cmd: &str) -> Result<()> {
    ensure!(intercept(patterns, cmd).is_none(), "COMMAND_INTERCEPTED");
    Ok(())
}
#[derive(Default)]
pub struct Output {
    pub data: [Vec<u8>; 2],
    pub cursor: [usize; 2],
}
pub type Shared = Arc<Mutex<Output>>;
impl Output {
    pub fn snapshot(&self) -> Value {
        json!({"stdout":String::from_utf8_lossy(&self.data[0]),"stderr":String::from_utf8_lossy(&self.data[1]),"code":null})
    }
}
pub struct Work {
    pub dir: File,
    pub path: PathBuf,
}
impl Work {
    pub fn command(&self, name: &Path) -> Result<Command> {
        let mut c = Command::new(name);
        c.env_clear().current_dir(tm_security::fd(&self.dir));
        for k in [
            "HOME",
            "PREFIX",
            "TMPDIR",
            "LANG",
            "LC_ALL",
            "TZ",
            "ANDROID_ROOT",
            "ANDROID_DATA",
            "ANDROID_RUNTIME_ROOT",
            "ANDROID_ART_ROOT",
            "ANDROID_TZDATA_ROOT",
            "LD_LIBRARY_PATH",
            "LD_PRELOAD",
        ] {
            if let Some(val) = env::var_os(k) {
                c.env(k, val);
            }
        }
        let path = env::join_paths(
            env::split_paths(&env::var_os("PATH").unwrap_or_default()).filter(|p| p.is_absolute()),
        )?;
        c.env("PATH", path)
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("NO_COLOR", "1");
        Ok(c)
    }
}
struct Group(Option<Pid>);
impl Drop for Group {
    fn drop(&mut self) {
        if let Some(pid) = self.0 {
            let _ = kill_process_group(pid, Signal::KILL);
        }
    }
}
pub async fn run(mut cmd: Command, out: Shared, input: Option<String>) -> Result<Value> {
    let mut child = cmd
        .process_group(0)
        .kill_on_drop(true)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let mut group = Group(Some(
        Pid::from_raw(child.id().context("PROCESS_ERROR")? as i32).context("PROCESS_ERROR")?,
    ));
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    let mut stdin = child.stdin.take();
    let send = async move {
        if let (Some(w), Some(s)) = (stdin.as_mut(), input) {
            w.write_all(s.as_bytes()).await?;
            w.shutdown().await?;
        }
        Ok::<_, std::io::Error>(())
    };
    let receive = async {
        let mut done = [false; 2];
        let mut a = [0; 16384];
        let mut b = [0; 16384];
        while !done[0] || !done[1] {
            let (i, bytes) = tokio::select! {n=stdout.read(&mut a),if !done[0]=>(0,&a[..n?]),n=stderr.read(&mut b),if !done[1]=>(1,&b[..n?])};
            if bytes.is_empty() {
                done[i] = true;
                continue;
            }
            let mut buf = out.lock().unwrap();
            let free = LIMIT - buf.data[0].len() - buf.data[1].len();
            buf.data[i].extend_from_slice(&bytes[..bytes.len().min(free)]);
            if free < bytes.len() {
                return Ok::<_, std::io::Error>(None);
            }
        }
        Ok(Some(child.wait().await?))
    };
    let (status, _) = tokio::try_join!(receive, send)?;
    let mut result = out.lock().unwrap().snapshot();
    if let Some(s) = status {
        group.0 = None;
        result["code"] = json!(s.code());
        result["signal"] = json!(s.signal());
    } else {
        result["error_code"] = json!("OUTPUT_LIMIT_EXCEEDED");
        result["outputLimit"] = json!(true);
    }
    Ok(result)
}
#[test]
fn patterns() {
    assert_eq!(
        intercept(&["git push *".into()], " git   push origin "),
        Some(1)
    );
    assert_eq!(intercept(&["a.b".into()], "axb"), None);
}
