mod archive;
mod scan;
mod text;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File, Metadata, Permissions},
    io::{Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};
use tm_core::{BASE, LIMIT, resolve};
use tm_security::{Entry, Policy, fd};
static MUTATION: Mutex<()> = Mutex::new(());
static SLOTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);
fn read(e: &Entry, max: usize) -> Result<Vec<u8>> {
    let mut b = vec![];
    let f = File::open(e.pinned()?)?;
    ensure!(f.metadata()?.len() <= max as u64, "File exceeds size limit");
    f.take(max as u64 + 1).read_to_end(&mut b)?;
    ensure!(b.len() <= max, "File exceeds size limit");
    Ok(b)
}
fn publish(e: &Entry, b: &[u8]) -> Result<()> {
    ensure!(b.len() <= LIMIT, "Content exceeds file size limit");
    let mut tmp = tempfile::Builder::new()
        .prefix(".mcp-write-")
        .tempfile_in(fd(&e.parent))?;
    tmp.write_all(b)?;
    if let Some(m) = &e.old {
        ensure!(m.is_file(), "Regular file required");
        rustix::fs::access(e.pinned()?, rustix::fs::Access::WRITE_OK)?;
        tmp.as_file()
            .set_permissions(Permissions::from_mode(m.mode() & 0o777))?;
    }
    tmp.as_file().sync_all()?;
    e.unchanged()?;
    tmp.persist(&e.at)?;
    Ok(())
}
fn timestamp(m: &Metadata) -> Result<String> {
    let d = chrono::DateTime::<chrono::Utc>::from(m.modified()?);
    Ok(d.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
fn listing(root: &Path, policy: &Policy, e: &Entry, args: &Value) -> Result<String> {
    let find = args["action"] == "find";
    let matcher = globset::Glob::new(args["pattern"].as_str().unwrap_or("*"))?.compile_matcher();
    let mut todo = vec![(e.path.clone(), 0)];
    let mut items = vec![];
    let mut hits = vec![];
    let mut scanned = 0;
    let mut bytes = 0;
    while let Some((dir, depth)) = todo.pop() {
        ensure!(depth <= 64, "Directory depth limit exceeded");
        let handle = tm_security::directory(&dir)?;
        for item in fs::read_dir(fd(&handle))? {
            scanned += 1;
            ensure!(scanned <= 10000, "Directory entry limit exceeded");
            let item = item?;
            let Ok(name) = item.file_name().into_string() else {
                continue;
            };
            let Ok(path) = resolve(&dir, &name) else {
                continue;
            };
            if !policy.allows(root, &path, false) {
                continue;
            }
            let m = fs::symlink_metadata(item.path())?;
            if m.is_dir() {
                if tm_security::directory(&path).is_err() {
                    continue;
                }
                if find {
                    todo.push((path, depth + 1));
                    continue;
                }
            } else if !m.is_file() || m.nlink() != 1 {
                continue;
            }
            if !find {
                items.push(json!({"name":name,"dir":m.is_dir(),"symlink":false,"size":m.len(),"mtime":timestamp(&m)?}))
            } else if matcher.is_match(&name) {
                let s = path.display().to_string();
                bytes += s.len() + 1;
                ensure!(bytes <= LIMIT, "Output limit exceeded");
                hits.push(s)
            }
        }
    }
    if !find {
        return Ok(serde_json::to_string_pretty(&items)?);
    }
    hits.sort();
    Ok(if hits.is_empty() {
        "(none)".into()
    } else {
        hits.join("\n")
    })
}
fn operate(root: &Path, p: &Policy, target: &Path, a: &Value, legacy: bool) -> Result<String> {
    let action = a["action"].as_str().context("Action required")?;
    let writes = matches!(
        action,
        "create_file" | "create_dir" | "append" | "delete" | "replace" | "move" | "chmod"
    );
    p.check(root, target, writes)?;
    let dest = if matches!(action, "copy" | "move") {
        let d = resolve(
            Path::new(BASE),
            a["dest"].as_str().context("Destination required")?,
        )?;
        p.check(root, &d, true)?;
        Some(d)
    } else {
        ensure!(a.get("dest").is_none(), "Unexpected destination");
        None
    };
    let _guard = if writes || dest.is_some() {
        Some(MUTATION.lock().map_err(|_| anyhow::anyhow!("Busy"))?)
    } else {
        None
    };
    if legacy && matches!(action, "create_file" | "create_dir") {
        fs::create_dir_all(target.parent().context("Missing parent")?)?;
    }
    let e = Entry::new(target)?;
    let path = target.display();
    let dir = e.old.as_ref().is_some_and(Metadata::is_dir);
    if dir {
        ensure!(
            matches!(action, "list" | "info" | "create_dir" | "delete" | "find"),
            "Regular file required"
        )
    }
    let content = || a["content"].as_str().context("Content required");
    Ok(match action {
        "list" | "find" if dir => listing(root, p, &e, a)?,
        "info" => {
            let m = e.old.as_ref().context("File not found")?;
            serde_json::to_string_pretty(
                &json!({"path":target,"type":if dir{"dir"}else{"file"},"size":m.len(),"mode":format!("{:o}",m.mode()&0o7777),"modified":timestamp(m)?}),
            )?
        }
        "create_dir" => {
            if !dir {
                fs::DirBuilder::new().mode(0o700).create(&e.at)?
            }
            format!("Created: {path}")
        }
        "delete" => {
            e.unchanged()?;
            if dir {
                fs::remove_dir(&e.at)?
            } else if e.old.is_some() {
                fs::remove_file(&e.at)?
            }
            format!("Deleted: {path}")
        }
        "create_file" => {
            publish(&e, content()?.as_bytes())?;
            format!("Created: {path}")
        }
        "append" => {
            let data = content()?.as_bytes();
            ensure!(data.len() <= LIMIT, "File too large");
            let mut bytes = if e.old.is_some() {
                read(&e, LIMIT - data.len())?
            } else {
                vec![]
            };
            bytes.extend_from_slice(data);
            publish(&e, &bytes)?;
            format!("Appended: {path}")
        }
        "copy" | "move" => {
            ensure!(e.old.is_some(), "File not found");
            let d = dest.unwrap();
            let to = Entry::new(&d)?;
            ensure!(
                to.old.as_ref().is_none_or(Metadata::is_file),
                "Regular file required"
            );
            if action == "copy" {
                ensure!(target != d, "Same file");
                publish(&to, &read(&e, LIMIT)?)?;
                format!("Copied: {path} -> {}", d.display())
            } else {
                e.unchanged()?;
                to.unchanged()?;
                fs::rename(&e.at, &to.at)?;
                format!("Moved: {path} -> {}", d.display())
            }
        }
        "read_file" => String::from_utf8_lossy(&read(&e, LIMIT)?).into_owned(),
        "head" | "tail" | "hash" | "wc" => scan::scan(File::open(e.pinned()?)?, a)?,
        "search" | "replace" | "extract_lines" => {
            let (s, n) = text::process(&String::from_utf8_lossy(&read(&e, LIMIT)?), a)?;
            if action == "replace" {
                if n > 0 {
                    publish(&e, s.as_bytes())?
                }
                format!("Replaced. {n} matches replaced.")
            } else {
                s
            }
        }
        "chmod" if legacy => {
            let mode = a["mode"].as_str().unwrap_or("644");
            fs::set_permissions(
                e.pinned()?,
                Permissions::from_mode(u32::from_str_radix(mode, 8)?),
            )?;
            format!("Chmod {mode}: {path}")
        }
        _ => bail!("Unsupported file action or target"),
    })
}
pub async fn call(root: Option<PathBuf>, policy: Arc<Policy>, args: Value) -> Result<String> {
    let target = resolve(
        Path::new(BASE),
        args["target"].as_str().context("Missing path")?,
    )?;
    let action = args["action"]
        .as_str()
        .context("Missing action")?
        .to_owned();
    let legacy = root.is_none();
    if legacy && matches!(action.as_str(), "compress" | "extract") {
        return archive::run(&target, &args).await;
    }
    let root = root.unwrap_or_else(|| "/proc".into());
    let (r, p, t) = (root.clone(), policy.clone(), target.clone());
    let slot = SLOTS.try_acquire().context("BUSY")?;
    let result = tokio::task::spawn_blocking(move || {
        let _slot = slot;
        operate(&r, &p, &t, &args, legacy)
    })
    .await?;
    let output = match result {
        Err(e)
            if policy.shizuku.enabled
                && e.downcast_ref::<std::io::Error>()
                    .is_some_and(|i| i.kind() == std::io::ErrorKind::PermissionDenied) =>
        {
            tm_platform::read(&root, &policy, &target, &action).await?
        }
        v => v?,
    };
    ensure!(output.len() <= LIMIT, "Output limit exceeded");
    Ok(output)
}
