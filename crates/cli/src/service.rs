//! Per-installation service management. Never signal a PID read from disk.
use anyhow::{Context, Result, bail, ensure};
use std::{
    env,
    fs::{self, File},
    io::ErrorKind,
    os::unix::fs::FileTypeExt,
    path::{Path, PathBuf},
    process::{self, Stdio},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{UnixListener, UnixStream},
    process::Command,
    time::{sleep, timeout},
};

const WAIT: Duration = Duration::from_secs(10);
const RETRY: Duration = Duration::from_millis(30);
const STATUS: u8 = 1;
const STOP: u8 = 2;

// Keep the directory open for the lifetime of the socket. This also keeps the
// Unix address short when an independent installation has a long path.
struct Control(File);
impl Control {
    fn open(root: &Path) -> Result<Self> {
        Ok(Self(File::open(tm_security::config(root)?)?))
    }
    fn path(&self) -> PathBuf {
        tm_security::fd(&self.0).join(".mcptcl-server.sock")
    }
    fn listen(&self) -> Result<UnixListener> {
        self.0.try_lock().context("服务正在启动或已运行")?;
        let path = self.path();
        // A killed process releases its lock but leaves the socket behind.
        if let Ok(m) = fs::symlink_metadata(&path) {
            ensure!(m.file_type().is_socket(), "控制路径已被其他文件占用");
            fs::remove_file(&path)?;
        }
        Ok(UnixListener::bind(path)?)
    }
    async fn request(&self, op: u8) -> Result<Option<Info>> {
        let mut stream = match UnixStream::connect(self.path()).await {
            Ok(s) => s,
            Err(e) if matches!(e.kind(), ErrorKind::NotFound | ErrorKind::ConnectionRefused) => {
                return Ok(None);
            }
            Err(e) => return Err(e.into()),
        };
        stream.write_u8(op).await?;
        let info = Info {
            pid: stream.read_u32().await?,
            port: stream.read_u16().await?,
            auth: stream.read_u8().await? != 0,
            background: stream.read_u8().await? != 0,
        };
        if op == STOP {
            // The worker holds this lock until HTTP shutdown and socket cleanup.
            loop {
                match self.0.try_lock() {
                    Ok(()) => {
                        self.0.unlock()?;
                        break;
                    }
                    Err(fs::TryLockError::WouldBlock) => sleep(RETRY).await,
                    Err(fs::TryLockError::Error(e)) => return Err(e.into()),
                }
            }
        }
        Ok(Some(info))
    }
}

struct Info {
    pid: u32,
    port: u16,
    auth: bool,
    background: bool,
}
impl Info {
    fn display(&self, state: &str) -> String {
        let mode = if self.background { "后台" } else { "前台" };
        let auth = if self.auth {
            "已开启 (Bearer)"
        } else {
            "已关闭，本机其他程序也可访问"
        };
        let url = format!("http://127.0.0.1:{}", self.port);
        format!(
            "Termux MCP {state}（{mode}，PID {}）\nStreamable HTTP  {url}/mcp\nSSE              {url}/sse\n认证             {auth}",
            self.pid
        )
    }
    async fn reply(&self, mut stream: UnixStream) -> std::io::Result<bool> {
        let op = stream.read_u8().await?;
        if !matches!(op, STATUS | STOP) {
            return Ok(false);
        }
        stream.write_u32(self.pid).await?;
        stream.write_u16(self.port).await?;
        stream.write_u8(self.auth.into()).await?;
        stream.write_u8(self.background.into()).await?;
        Ok(op == STOP)
    }
    async fn shutdown(self, listener: Option<UnixListener>) {
        let Some(listener) = listener else {
            return std::future::pending().await;
        };
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                sleep(RETRY).await;
                continue;
            };
            let reply = timeout(Duration::from_secs(1), self.reply(stream)).await;
            if matches!(reply, Ok(Ok(true))) {
                return;
            }
        }
    }
}

fn port() -> Result<Option<u16>> {
    env::var_os("MCP_PORT")
        .map(|s| s.to_string_lossy().parse().context("MCP_PORT 无效"))
        .transpose()
}

async fn serve(root: Option<PathBuf>, background: bool) -> Result<bool> {
    if background {
        ensure!(root.is_some(), "后台运行需要安装目录");
        rustix::process::setsid().context("无法脱离终端")?;
    }
    let port = port()?.unwrap_or(6218);
    let token = super::token(root.as_deref())?;
    let auth = root
        .as_deref()
        .map(tm_security::load)
        .transpose()?
        .is_none_or(|p| p.auth_enabled);
    let control = root.as_deref().map(Control::open).transpose()?;
    let mut listening = false;
    let result = tm_server::run(root, token, port, auth, |port| {
        let listener = control.as_ref().map(Control::listen).transpose()?;
        listening = listener.is_some();
        let info = Info {
            pid: process::id(),
            port,
            auth,
            background,
        };
        if !background {
            eprintln!("{}\n按 Ctrl+C 停止服务", info.display("启动成功"));
        }
        Ok(info.shutdown(listener))
    })
    .await;
    if let Some(control) = control.filter(|_| listening) {
        fs::remove_file(control.path())?;
    }
    result?;
    Ok(true)
}

async fn start(control: &Control, port: u16) -> Result<Info> {
    let mut child = Command::new(env::current_exe()?)
        .args(["server", "__worker"])
        .env("MCP_PORT", port.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    let pid = child.id().context("无法获取后台进程 PID")?;
    let ready = timeout(WAIT, async {
        loop {
            if child.try_wait()?.is_some() {
                let mut error = String::new();
                if let Some(stderr) = child.stderr.take() {
                    stderr.take(2048).read_to_string(&mut error).await?;
                }
                bail!("后台启动失败，{}", error.trim());
            }
            if let Some(info) = control.request(STATUS).await?
                && info.pid == pid
            {
                return Ok(info);
            }
            sleep(RETRY).await;
        }
    })
    .await
    .context("后台启动超时，请用 server --foreground 排查")
    .and_then(|result| result);
    if ready.is_err() {
        let _ = child.kill().await;
    }
    ready
}

pub async fn command(root: Option<PathBuf>, args: &[&str]) -> Result<bool> {
    match args {
        ["__worker"] => return serve(root, true).await,
        ["--foreground"] => return serve(root, false).await,
        [] if root.is_none() => return serve(root, false).await,
        [] | ["start" | "status" | "stop" | "restart"] => (),
        _ => bail!("请运行 mcptcl server --help 查看用法"),
    }
    let root = root.context("后台管理需要安装目录")?;
    let control = Control::open(&root)?;
    let stopping = matches!(args, ["stop" | "restart"]);
    let requested = match args {
        ["stop" | "status"] => None,
        _ => port()?,
    };
    let op = if stopping { STOP } else { STATUS };
    let current = timeout(WAIT, control.request(op))
        .await
        .context("服务响应超时，请用 server status 核对状态")??;
    if args == ["stop"] {
        if let Some(info) = current {
            println!("Termux MCP 已停止（PID {}）", info.pid);
        } else {
            println!("Termux MCP 未运行");
        }
        return Ok(true);
    }
    if args == ["status"] && current.is_none() {
        println!("Termux MCP 未运行");
        return Ok(false);
    }
    if let Some(info) = current.as_ref().filter(|_| !stopping) {
        println!("{}", info.display("已在运行"));
        return Ok(true);
    }
    let port = requested
        .or_else(|| current.map(|i| i.port))
        .unwrap_or(6218);
    let info = start(&control, port).await?;
    println!("{}", info.display("启动成功"));
    println!("查看状态  mcptcl server status    停止  mcptcl server stop");
    Ok(true)
}
