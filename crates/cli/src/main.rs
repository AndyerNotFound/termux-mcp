use anyhow::{Context, Result};
use clap::Parser;
use std::{
    env,
    path::{Path, PathBuf},
    process::ExitCode,
};
#[derive(Parser)]
#[command(
    version,
    about = "Authenticated local MCP service for Termux",
    after_help = "Commands: server, client, install, migrate <old-root> <new-root>, setup, uninstall, upgrade, doctor, tools, git, intercept, chmod, log, shizuku-setup, shizuku"
)]
struct Cli {
    #[arg(trailing_var_arg=true,num_args=1..)]
    args: Vec<String>,
}
fn root(args: &[&str]) -> Result<Option<PathBuf>> {
    let exe = env::current_exe()?;
    // Identify the package by its on-disk location, not argv[0] or a mutable
    // environment variable. A missing HOME must not enable legacy shell mode.
    if exe.ends_with("usr/bin/termux-mcp") {
        if args == ["upgrade"] {
            anyhow::bail!("APT manages this installation; use apt install ./<new-package>.deb");
        }
        if matches!(args, ["migrate", _, _]) {
            return Ok(None);
        }
        let home = env::var_os("HOME").context("Missing HOME")?;
        return Ok(Some(tm_manager::package_root(Path::new(&home))?));
    }
    if let Some(app) = exe.parent().filter(|p| p.ends_with("app")) {
        return Ok(Some(app.parent().context("Invalid install")?.to_owned()));
    }
    Ok(env::var_os("TERMUX_MCP_ROOT").map(PathBuf::from))
}
fn token(root: Option<&Path>) -> Result<String> {
    if let Some(dir) = root {
        let path = tm_security::config(dir)?.join("token");
        if path.try_exists()? {
            return Ok(String::from_utf8(tm_security::private(&path, 4096)?)?
                .trim_end_matches('\n')
                .into());
        }
    }
    env::var("MCP_AUTH_TOKEN").context("MCP_AUTH_TOKEN required")
}
async fn run() -> Result<bool> {
    let cli = Cli::parse();
    let args = cli.args.iter().map(String::as_str).collect::<Vec<_>>();
    let root = root(&args)?;
    match args.as_slice() {
        ["server"] => {
            let port = env::var("MCP_PORT")
                .unwrap_or_else(|_| "6218".into())
                .parse()?;
            let auth = token(root.as_deref())?;
            tm_server::run(root, auth, port).await?
        }
        ["client", rest @ ..] => {
            let auth = token(root.as_deref()).ok();
            return tm_client::run(rest, root.as_deref(), auth.as_deref()).await;
        }
        _ => tm_manager::run(root.as_deref(), &args).await?,
    };
    Ok(true)
}
#[tokio::main(worker_threads = 2)]
async fn main() -> ExitCode {
    tracing_subscriber::fmt()
        .with_writer(std::io::stderr)
        .with_target(false)
        .with_ansi(false)
        .init();
    match run().await {
        Ok(true) => ExitCode::SUCCESS,
        Ok(false) => ExitCode::FAILURE,
        Err(e) => {
            eprintln!("termux-mcp: {e}");
            ExitCode::FAILURE
        }
    }
}
