//! Optional read-only Android bridge. The reviewed fixed shell program is part
//! of the binary; neither a command nor a program path is accepted from MCP.
use anyhow::{Context, Result, ensure};
use rustix::{
    fs::{Mode, OFlags, open},
    process::getuid,
};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{fs, io::Read, os::unix::fs::MetadataExt, path::Path, process::Stdio, time::Duration};
use tm_core::{LIMIT, resolve};
use tm_security::{Bridge, Fingerprints, Policy, android_scaffold, private_dir};
use tokio::{io::AsyncReadExt, process::Command, time::timeout};

pub fn inspect(dir: &Path) -> Result<Fingerprints> {
    private_dir(dir)?;
    ensure!(
        !dir.to_string_lossy()
            .contains(|c: char| c.is_whitespace() || "*?[]".contains(c)),
        "Invalid bridge directory"
    );
    let uid = getuid().as_raw();
    for p in dir.ancestors().skip(1) {
        let m = fs::symlink_metadata(p)?;
        let system = cfg!(target_os = "android")
            && p.starts_with("/data")
            && android_scaffold(p)
            && m.uid() == 1000
            && m.gid() == 1000
            && m.mode() & 2 == 0;
        ensure!(
            m.is_dir()
                && (system
                    || ((m.uid() == 0 || m.uid() == uid)
                        && (m.mode() & 0o022 == 0 || m.mode() & 0o1000 != 0))),
            "Unsafe parent"
        );
    }
    let digest = |name: &str, limit: u64, dex: bool| -> Result<String> {
        let f = fs::File::from(open(
            dir.join(name),
            OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::RDONLY,
            Mode::empty(),
        )?);
        let m = f.metadata()?;
        ensure!(
            m.uid() == uid
                && m.is_file()
                && m.nlink() == 1
                && m.mode() & 0o7022 == 0
                && (!dex || m.mode() & 0o222 == 0)
                && m.len() <= limit,
            "Invalid bridge permissions"
        );
        let mut data = vec![];
        Read::take(&f, limit + 1).read_to_end(&mut data)?;
        let after = f.metadata()?;
        ensure!(
            data.len() as u64 == m.len()
                && m.ctime() == after.ctime()
                && m.ctime_nsec() == after.ctime_nsec()
                && if dex {
                    data.len() >= 8
                        && data.starts_with(b"dex\n")
                        && data[4..7].iter().all(u8::is_ascii_digit)
                        && data[7] == 0
                } else {
                    data.starts_with(b"#!")
                },
            "Invalid bridge export"
        );
        Ok(format!("{:x}", Sha256::digest(data)))
    };
    Ok(Fingerprints {
        rish: digest("rish", 65536, false)?,
        dex: digest("rish_shizuku.dex", 33554432, true)?,
    })
}
async fn invoke(b: &Bridge, action: &str, p: &str) -> Result<String> {
    let dir = b.directory.as_ref().context("Missing bridge")?;
    ensure!(Some(inspect(dir)?) == b.fingerprints, "Bridge changed");
    let limit = match action {
        "probe" => 0,
        "list" => 10000,
        _ => LIMIT,
    };
    let cmd = format!(
        "set -- '{}' '{}' '{}'\n{}",
        action,
        p.replace('\'', "'\\''"),
        limit,
        include_str!("../../../src/shizuku-command.sh")
    );
    let package = std::env::var("TERMUX_APP__PACKAGE_NAME")
        .ok()
        .filter(|s| {
            s.contains('.')
                && s.split('.').all(|part| {
                    !part.is_empty() && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
                })
        })
        .unwrap_or_else(|| "com.termux".into());
    let mut child = Command::new("/system/bin/sh")
        .arg(dir.join("rish"))
        .args(["-c", &cmd])
        .env_clear()
        .env("PATH", "/system/bin")
        .env("RISH_APPLICATION_ID", package)
        .env("RISH_PRESERVE_ENV", "0")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    timeout(Duration::from_secs(15), async {
        let mut out = vec![];
        let mut err = vec![];
        let mut stdout = child.stdout.take().unwrap().take((LIMIT + 1) as u64);
        let mut stderr = child.stderr.take().unwrap().take(1);
        tokio::try_join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err))?;
        ensure!(
            err.is_empty() && out.len() <= LIMIT && child.wait().await?.success(),
            "Bridge failed"
        );
        Ok(String::from_utf8(out)?)
    })
    .await?
}
pub async fn probe(b: &Bridge) -> Result<()> {
    ensure!(
        invoke(b, "probe", "/").await? == "TMCP1:2000\n",
        "Not authorized"
    );
    Ok(())
}
fn time(s: &str) -> Result<chrono::DateTime<chrono::Utc>> {
    chrono::DateTime::from_timestamp(s.parse()?, 0).context("Invalid timestamp")
}
pub async fn read(root: &Path, policy: &Policy, path: &Path, action: &str) -> Result<String> {
    let p = path.to_str().context("Invalid path")?;
    ensure!(
        policy.shizuku.enabled
            && matches!(action, "list" | "read_file" | "info")
            && policy.allows(root, path, false)
            && (path.starts_with("/storage/emulated/0") || p.starts_with("/data/local/tmp/"))
            && !p.contains('\u{fffd}'),
        "MCP_ACCESS_DENIED"
    );
    let s = invoke(&policy.shizuku, action, p).await?;
    if action == "read_file" {
        return Ok(s);
    }
    if action == "info" {
        let row = s.split_whitespace().collect::<Vec<_>>();
        ensure!(
            row.len() == 4 && matches!(row[0], "file" | "dir"),
            "Invalid metadata"
        );
        return Ok(serde_json::to_string_pretty(
            &json!({"path":path,"type":row[0],"size":row[1].parse::<u64>()?,"mode":row[2],"modified":time(row[3])?}),
        )?);
    }
    let mut rows = vec![];
    let mut it = s.split_terminator('\0');
    while let Some(name) = it.next() {
        let row = it
            .next()
            .context("Invalid list")?
            .split_whitespace()
            .collect::<Vec<_>>();
        ensure!(row.len() == 3 && rows.len() < 10000, "Invalid list");
        if name.contains('/')
            || matches!(name, "." | "..")
            || !resolve(path, name).is_ok_and(|v| policy.allows(root, &v, false))
        {
            continue;
        }
        rows.push(json!({"name":name,"dir":row[0]=="dir","size":row[1].parse::<u64>()?,"mtime":time(row[2])?,"symlink":false}));
    }
    Ok(serde_json::to_string_pretty(&rows)?)
}
