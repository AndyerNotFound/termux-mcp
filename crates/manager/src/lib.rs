mod install;
use anyhow::{Context, Result, bail, ensure};
pub use install::package_root;
use sha2::{Digest, Sha256};
use std::{
    env,
    path::{Path, PathBuf},
};
use tm_core::resolve;
use tm_execution::{executable, intercept};
use tm_security::{self as security, Bridge, Execution, GRANTS, Remote, Rule, TOOLS};
fn absolute(s: &str) -> Result<PathBuf> {
    resolve(&env::current_dir()?, s)
}
fn lock(root: &Path) -> Result<security::Lock> {
    let key = format!("{:x}", Sha256::digest(root.as_os_str().as_encoded_bytes()));
    security::Lock::new(
        root.parent()
            .context("Missing parent")?
            .join(format!(".mcptcl-layout-{}.lock", &key[..24])),
    )
}
fn installed(name: &str) -> bool {
    executable(name).is_some() || (name == "python" && executable("python3").is_some())
}
fn setup_pkg(name: &str) -> Result<()> {
    if installed(name) {
        return Ok(());
    }
    let prefix = PathBuf::from(env::var("PREFIX")?);
    let pkg = prefix.join("bin/pkg");
    ensure!(
        prefix.is_absolute() && Some(&pkg) == executable("pkg").as_ref(),
        "Termux pkg required"
    );
    let ok = std::process::Command::new(pkg)
        .env_remove("MCP_AUTH_TOKEN")
        .args(["install", name])
        .status()?
        .success();
    ensure!(ok && installed(name), "Package unavailable");
    Ok(())
}
fn toggle(e: &mut Execution, group: &str, op: &str, value: &str) -> Result<()> {
    let tools = group == "tools";
    ensure!(
        (if tools { TOOLS } else { GRANTS }).contains(&value),
        "Unknown permission"
    );
    let enable = op == "enable";
    if enable && (!tools || value == "git") {
        ensure!(installed("git"), "GIT_NOT_INSTALLED")
    }
    let set = if tools { &mut e.tools } else { &mut e.git };
    let was = set.iter().any(|v| v == value);
    if enable && !was {
        set.push(value.to_owned())
    } else if !enable {
        set.retain(|v| v != value)
    }
    if tools && value == "git" {
        if !enable {
            e.git.clear();
            e.remotes.clear()
        } else if !was && e.git.is_empty() {
            e.git.push("read".into())
        }
    }
    Ok(())
}
fn change(e: &mut Execution, args: &[&str]) -> Result<()> {
    match args {
        ["tools", "preset", name @ ("coding" | "default")] => {
            e.tools = vec!["file".into()];
            e.git.clear();
            e.remotes.clear();
            if *name == "coding" {
                ensure!(installed("git"), "GIT_NOT_INSTALLED");
                e.tools = ["shell", "git", "test"].map(String::from).to_vec();
                e.git.push("read".into())
            }
        }
        [
            group @ ("tools" | "git"),
            op @ ("enable" | "disable"),
            value,
        ] => toggle(e, group, op, value)?,
        ["git", "allow", dir, name, _] | ["git", "revoke", dir, name] => {
            let cwd = absolute(dir)?;
            e.remotes.retain(|r| r.cwd != cwd || r.name != *name);
            if let Some(url) = args.get(4) {
                e.remotes.push(Remote {
                    cwd,
                    name: name.to_string(),
                    url: url.to_string(),
                })
            }
        }
        ["intercept", "remove", n] => {
            let index = n.parse::<usize>()?;
            ensure!((1..=e.intercept.len()).contains(&index), "Unknown rule");
            e.intercept.remove(index - 1);
        }
        ["intercept", pattern] if !matches!(*pattern, "check" | "remove") => {
            let s = pattern.trim().to_string();
            if !e.intercept.contains(&s) {
                e.intercept.push(s)
            }
        }
        _ => bail!("Invalid manager arguments"),
    };
    Ok(())
}
pub async fn run(root: Option<&Path>, args: &[&str]) -> Result<()> {
    if let ["migrate", source, dest] = args
        && root.is_none()
    {
        return install::migrate(source, dest);
    }
    if let ["install", dest] = args
        && root.is_none()
    {
        return install::create(None, dest, None);
    }
    let root = root.context("TERMUX_MCP_ROOT required; run through mcptcl")?;
    security::private_dir(root)?;
    let _guard = lock(root)?;
    match args {
        ["install", dest] => install::create(Some(root), dest, None)?,
        ["install", dest, alias] => install::create(Some(root), dest, Some(alias))?,
        ["uninstall", target] => install::remove(root, target)?,
        ["setup", op @ ("--git" | "--python" | "--make")] => setup_pkg(&op[2..])?,
        ["setup", target] => install::setup(root, target)?,
        ["upgrade"] => install::upgrade(root)?,
        ["doctor"] => {
            for name in ["node", "git", "python", "make", "pytest"] {
                println!(
                    "{name}: {}",
                    if installed(name) {
                        "installed"
                    } else {
                        "missing"
                    }
                );
            }
            println!(
                "tools: {}",
                security::load(root)?.execution.tools.join(", ")
            )
        }
        ["tools", "list" | "status"] => {
            let e = security::load(root)?.execution;
            for name in TOOLS {
                println!(
                    "{name}: {}",
                    if e.tools.iter().any(|s| s == name) {
                        "enabled"
                    } else {
                        "disabled"
                    }
                )
            }
        }
        ["git", "status"] => {
            let e = security::load(root)?.execution;
            println!("grants: {}", e.git.join(", "));
            for r in e.remotes {
                println!("{} {}", r.cwd.display(), r.name)
            }
        }
        ["intercept", "list"] => {
            for (i, rule) in security::load(root)?.execution.intercept.iter().enumerate() {
                println!("{}: {rule}", i + 1)
            }
        }
        ["intercept", "check", cmd] => {
            if let Some(i) = intercept(&security::load(root)?.execution.intercept, cmd) {
                println!("COMMAND_INTERCEPTED #{i}")
            } else {
                println!("NO_MATCH")
            }
        }
        ["chmod", mode, target] => {
            let path = absolute(target)?;
            security::update(root, |p| {
                ensure!(
                    *mode == "000" || !p.protected(root, &path),
                    "Protected path"
                );
                p.rules.retain(|r| r.path != path);
                p.rules.push(Rule {
                    path,
                    mode: mode.to_string(),
                });
                Ok(())
            })?
        }
        ["shizuku-setup", target] => {
            let dir = absolute(target)?;
            let f = tm_platform::inspect(&dir)?;
            security::update(root, |p| {
                p.shizuku = Bridge {
                    enabled: false,
                    directory: Some(dir),
                    fingerprints: Some(f),
                };
                Ok(())
            })?
        }
        ["shizuku", flag @ ("on" | "off")] => {
            let bridge = security::load(root)?.shizuku;
            let enable = *flag == "on";
            if enable {
                tm_platform::probe(&bridge).await?
            }
            security::update(root, |p| {
                ensure!(bridge == p.shizuku, "Bridge configuration changed");
                p.shizuku.enabled = enable;
                Ok(())
            })?
        }
        ["log", level] => security::update(root, |p| {
            p.log_level = level.to_string();
            Ok(())
        })?,
        _ => {
            security::update(root, |p| change(&mut p.execution, args))?;
            if matches!(
                args,
                ["tools", "preset", "coding"] | ["tools", "enable", "shell" | "test"]
            ) {
                eprintln!(
                    "Only use trusted clients. Shell and tests are not sandboxed by file permissions."
                )
            }
        }
    }
    Ok(())
}
#[test]
fn reset() {
    let mut e = Execution::default();
    change(&mut e, &["intercept", "rm *"]).unwrap();
    change(&mut e, &["tools", "enable", "shell"]).unwrap();
    change(&mut e, &["tools", "preset", "default"]).unwrap();
    assert_eq!(e.tools, ["file"]);
    assert_eq!(e.intercept, ["rm *"])
}
