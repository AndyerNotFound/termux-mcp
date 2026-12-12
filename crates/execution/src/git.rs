use crate::process::{Work, check, executable, run};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::path::Path;
use tm_core::resolve;
use tm_security::{Entry, Policy};
static WRITER: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
fn tree(p: &Policy, root: &Path, path: &Path, write: bool) -> Result<()> {
    p.check(root, path, write)?;
    ensure!(
        !root.starts_with(path)
            && !p
                .shizuku
                .directory
                .as_ref()
                .is_some_and(|d| d.starts_with(path))
            && !p
                .rules
                .iter()
                .any(|r| r.path.starts_with(path) && !p.allows(root, &r.path, write)),
        "MCP_ACCESS_DENIED"
    );
    Ok(())
}
pub fn grant<'a>(a: &Value, actions: &'a Value, p: &Policy) -> Result<&'a str> {
    let name = a["action"].as_str().context("INVALID_REQUEST")?;
    let spec = &actions[name];
    let grant = spec[0].as_str().context("INVALID_REQUEST")?;
    for key in a.as_object().unwrap().keys() {
        ensure!(
            matches!(
                key.as_str(),
                "action" | "cwd" | "cache" | "timeout" | "result_selector"
            ) || spec[1].as_array().unwrap().iter().any(|v| v == key),
            "INVALID_REQUEST"
        );
    }
    if let Some(required) = spec[2].as_array() {
        for k in required {
            ensure!(!a[k.as_str().unwrap()].is_null(), "INVALID_REQUEST")
        }
    }
    if let Some(msg) = a["message"].as_str() {
        ensure!(!msg.trim().is_empty(), "INVALID_REQUEST")
    }
    if let Some(branch) = a["branch"].as_str() {
        ensure!(
            branch != "HEAD"
                && !branch.contains("..")
                && branch.split('/').all(|x| !x.is_empty()
                    && !x.starts_with('.')
                    && !x.ends_with('.')
                    && !x.ends_with(".lock")),
            "INVALID_REQUEST"
        )
    }
    if let Some(paths) = a["paths"].as_array() {
        ensure!(
            !matches!(name, "blame" | "discard_hunk") || paths.len() == 1,
            "INVALID_REQUEST"
        );
        for v in paths {
            let s = v.as_str().unwrap();
            ensure!(
                !s.bytes().any(|b| b.is_ascii_control())
                    && s.split('/').all(|c| !matches!(c, "" | "." | ".." | ".git")),
                "INVALID_REQUEST"
            )
        }
    }
    ensure!(
        p.execution.git.iter().any(|x| x == grant)
            && (grant != "remote" || p.execution.git.iter().any(|x| x == "write")),
        "GIT_PERMISSION_DENIED"
    );
    Ok(grant)
}
fn arguments(a: &Value, target: &str) -> Result<Vec<String>> {
    let action = a["action"].as_str().unwrap();
    let branch = a["branch"].as_str().unwrap_or_default();
    let mut argv = vec![];
    let mut add = |s: &str| argv.push(s.to_owned());
    let mut paths = true;
    match action {
        "status" => {
            add("status");
            add("--short");
            add("--branch");
            add("--ignore-submodules=all")
        }
        "diff" | "numstat" | "discard_hunk" | "show" => {
            add(if action == "show" { "show" } else { "diff" });
            for s in ["--no-ext-diff", "--no-textconv", "--no-color"] {
                add(s)
            }
            if action == "show" {
                add("--format=short");
                add(a["revision"].as_str().unwrap_or("HEAD"))
            } else {
                for s in [
                    "--ignore-submodules=all",
                    "--src-prefix=a/",
                    "--dst-prefix=b/",
                ] {
                    add(s)
                }
                if action == "numstat" {
                    add("--numstat")
                }
                if a["staged"] == true {
                    add("--cached")
                }
            }
        }
        "log" => {
            add("log");
            add("--oneline");
            add("-n");
            add(&a["limit"].as_u64().unwrap_or(20).to_string())
        }
        "blame" => {
            add("blame");
            add("--no-textconv")
        }
        "branches" => {
            add("branch");
            add("--list");
            add("--no-color");
            paths = false
        }
        "add" => add("add"),
        "commit" => {
            add("commit");
            add("--no-gpg-sign");
            add("-m");
            add(a["message"].as_str().unwrap())
        }
        "restore" => {
            add("restore");
            if a["staged"] == true {
                add("--staged")
            }
        }
        "checkout" => {
            add("switch");
            add("--no-guess");
            if a["create"] == true {
                add("-c")
            }
            add(branch);
            paths = false
        }
        "worktrees" | "worktree_add" | "worktree_remove" => {
            paths = false;
            add("worktree");
            match action {
                "worktrees" => {
                    add("list");
                    add("--porcelain")
                }
                "worktree_add" => {
                    add("add");
                    if a["create"] == true {
                        add("-b");
                        add(branch);
                        add(target)
                    } else {
                        add(target);
                        add(branch)
                    }
                }
                _ => {
                    add("remove");
                    add(target)
                }
            }
        }
        "fetch" | "pull" | "push" => {
            paths = false;
            add(action);
            let reference = format!("refs/heads/{branch}");
            match action {
                "pull" => {
                    add("--ff-only");
                    add("--no-rebase");
                    add("--no-recurse-submodules")
                }
                "fetch" => {
                    add("--no-tags");
                    add("--no-recurse-submodules")
                }
                _ => {
                    add("--no-follow-tags");
                    add("--recurse-submodules=no")
                }
            }
            add(target);
            if action == "push" {
                add(&format!("{reference}:{reference}"))
            } else {
                add(&reference)
            }
        }
        _ => bail!("INVALID_REQUEST"),
    }
    if paths {
        add("--");
        if let Some(items) = a["paths"].as_array() {
            for v in items {
                add(v.as_str().unwrap())
            }
        }
    }
    Ok(argv)
}
fn hunk(diff: &str, n: usize) -> Result<String> {
    let mut items = diff.split("\n@@ -");
    let header = items.next().unwrap();
    ensure!(
        header.starts_with("diff --git ")
            && diff.matches("diff --git ").count() == 1
            && !header.lines().any(|l| [
                "new file",
                "deleted file",
                "old mode",
                "new mode",
                "rename from",
                "copy from"
            ]
            .iter()
            .any(|p| l.starts_with(p))),
        "INVALID_HUNK"
    );
    let body = items.nth(n).context("INVALID_HUNK")?;
    Ok(format!("{header}\n@@ -{}\n", body.trim_end_matches('\n')))
}
pub async fn execute(w: &Work, a: &Value, root: &Path, p: &Policy, grant: &str) -> Result<Value> {
    let write = grant != "read";
    let remote = grant == "remote";
    tree(p, root, &w.path, write)?;
    let _guard = if write {
        Some(WRITER.lock().await)
    } else {
        None
    };
    let mut target = String::new();
    let action = a["action"].as_str().unwrap();
    if remote {
        target = p
            .execution
            .remotes
            .iter()
            .find(|r| r.cwd == w.path && r.name == a["remote"].as_str().unwrap_or("origin"))
            .context("GIT_REMOTE_DENIED")?
            .url
            .clone()
    }
    if let Some(s) = a["path"].as_str() {
        let d = resolve(&w.path, s)?;
        tree(p, root, &d, true)?;
        ensure!(
            !d.starts_with(&w.path) && !w.path.starts_with(&d),
            "MCP_ACCESS_DENIED"
        );
        let e = Entry::new(&d)?;
        if action == "worktree_add" {
            ensure!(e.old.is_none(), "WORKTREE_EXISTS")
        } else {
            ensure!(
                e.old.is_some_and(|m| m.is_dir())
                    && Entry::new(&d.join(".git"))?
                        .old
                        .is_some_and(|m| m.is_file()),
                "MCP_ACCESS_DENIED"
            )
        }
        target = d.display().to_string()
    }
    let argv = arguments(a, &target)?;
    check(&p.execution.intercept, &format!("git {}", argv.join(" ")))?;
    let bin = executable("git").context("GIT_NOT_INSTALLED")?;
    let command = || -> Result<_> {
        let mut cmd = w.command(&bin)?;
        cmd.env("GIT_ALLOW_PROTOCOL", if remote { "https" } else { "" })
            .env("GIT_NO_LAZY_FETCH", "1")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .env("GIT_PAGER", "cat")
            .env("GIT_CEILING_DIRECTORIES", w.path.parent().unwrap())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .args([
                "--no-pager",
                "--literal-pathspecs",
                "-c",
                "core.hooksPath=/dev/null",
                "-c",
                "core.fsmonitor=false",
                "-c",
                "submodule.recurse=false",
                "-c",
                "protocol.allow=never",
                "-c",
                "http.followRedirects=false",
                "-c",
                "http.sslVerify=true",
            ]);
        Ok(cmd)
    };
    let mut cmd = command()?;
    cmd.args([
        "rev-parse",
        "--show-toplevel",
        "--path-format=absolute",
        "--git-common-dir",
        "--absolute-git-dir",
    ]);
    let info = run(cmd, Default::default(), None).await?;
    ensure!(info["code"] == 0, "GIT_REPOSITORY_REQUIRED");
    let rows = info["stdout"].as_str().unwrap().lines().collect::<Vec<_>>();
    ensure!(
        rows.len() == 3
            && Path::new(rows[0]) == w.path
            && rows[1].ends_with("/.git")
            && Path::new(rows[2]).starts_with(rows[1]),
        "MCP_ACCESS_DENIED"
    );
    tree(p, root, Path::new(rows[1]).parent().unwrap(), write)?;
    if remote {
        let mut c = command()?;
        c.args([
            "config",
            "--name-only",
            "--get-regexp",
            r"^url\..*\.(insteadof|pushinsteadof)$",
        ]);
        ensure!(
            run(c, Default::default(), None).await?["code"] == 1,
            "GIT_REMOTE_DENIED"
        )
    }
    let mut c = command()?;
    c.args(argv);
    let mut result = run(c, Default::default(), None).await?;
    if remote {
        result["stdout"] = json!(if result["code"] == 0 {
            format!("Git {action} completed")
        } else {
            String::new()
        });
        result["stderr"] = json!(if result["code"] == 0 {
            ""
        } else {
            "Git remote operation failed; check access locally"
        });
    }
    if action == "discard_hunk" && result["code"] == 0 {
        let patch = hunk(
            result["stdout"].as_str().unwrap(),
            a["hunk"].as_u64().unwrap() as usize,
        )?;
        check(&p.execution.intercept, "git apply --reverse")?;
        let mut c = command()?;
        c.args(["apply", "--reverse", "--whitespace=nowarn", "-"]);
        return run(c, Default::default(), Some(patch)).await;
    }
    Ok(result)
}
