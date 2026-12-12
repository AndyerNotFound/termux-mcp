//! Explicitly legacy only. Managed policies never expose archive operations.
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tm_core::{BASE, resolve};
use tokio::{process::Command, time::timeout};
static ARCHIVES: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
pub async fn run(target: &Path, args: &Value) -> Result<String> {
    let _lock = ARCHIVES.lock().await;
    let parent = target.parent().context("Missing parent")?;
    let compress = args["action"] == "compress";
    let dest = match args["dest"].as_str() {
        Some(d) => resolve(Path::new(BASE), d)?,
        None if compress => PathBuf::from(format!("{}.tar.gz", target.display())),
        None => parent.to_owned(),
    };
    ensure!(dest != target, "Same path");
    let mut cmd = Command::new("tar");
    cmd.env_remove("MCP_AUTH_TOKEN")
        .env_remove("TAR_OPTIONS")
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    if compress {
        cmd.arg("-czf")
            .arg(&dest)
            .arg("-C")
            .arg(parent)
            .arg("--")
            .arg(target.file_name().context("Invalid target")?);
    } else {
        std::fs::create_dir_all(&dest)?;
        cmd.arg("-xzf").arg(target).arg("-C").arg(&dest);
    }
    ensure!(
        timeout(Duration::from_secs(300), cmd.status())
            .await??
            .success(),
        "Archive operation failed"
    );
    Ok(if compress {
        format!("Compressed: {}", dest.display())
    } else {
        format!("Extracted: {} -> {}", target.display(), dest.display())
    })
}
