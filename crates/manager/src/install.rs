//! Native copies use a separate registry. Never adopt or recursively delete a
//! JS installation. Migration snapshots only the three private config files. A local, digest-pinned upgrade keeps the prior executable.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, DirBuilder, Permissions},
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};
use tm_core::id;
use tm_security::{self as sec, config, private, private_dir, save};
const REG: &str = ".mcptcl-native.json";
const BIN: &str = "app/termux-mcp";
const LAUNCHERS: [(&str, &str); 3] = [("start", "server"), ("client", "client"), ("mcptcl", "")];
const MAX: u64 = 128 * 1024 * 1024;
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn directory(p: &Path) -> Result<()> {
    DirBuilder::new().mode(0o700).create(p)?;
    private_dir(p)
}
fn launcher(cmd: &str) -> Result<String> {
    let prefix = env::var("PREFIX").unwrap_or_else(|_| "/usr".into());
    ensure!(
        prefix.starts_with('/')
            && prefix
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b"/._-".contains(&c)),
        "Unsafe PREFIX"
    );
    Ok(format!(
        "#!{prefix}/bin/sh\nset -eu\nself=$(readlink -f -- \"$0\")\nexec \"${{self%/*}}/app/termux-mcp\" {cmd} \"$@\"\n"
    ))
}
fn executable(p: &Path, data: &[u8]) -> Result<()> {
    let mut file = tempfile::Builder::new()
        .prefix(".mcptcl-")
        .tempfile_in(p.parent().context("Missing parent")?)?;
    file.write_all(data)?;
    file.as_file()
        .set_permissions(Permissions::from_mode(0o700))?;
    file.as_file().sync_all()?;
    file.persist_noclobber(p)?;
    Ok(())
}
fn provision_config(root: &Path) -> Result<()> {
    let d = root.join("config");
    if !d.try_exists()? {
        directory(&d)?
    }
    private_dir(&d)?;
    let token = d.join("token");
    if !token.try_exists()? {
        save(&token, format!("{}{}\n", id(), id()).as_bytes())?
    }
    let raw = private(&token, 4096)?;
    let auth = raw.strip_suffix(b"\n").unwrap_or(&raw);
    ensure!(
        auth.len() >= 32 && auth.iter().all(u8::is_ascii_graphic),
        "Invalid private token"
    );
    let servers = d.join("servers.json");
    if !servers.try_exists()? {
        save(
            &servers,
            &serde_json::to_vec_pretty(
                &json!({"servers":{"termux":{"url":"http://127.0.0.1:6218/sse","headers":{"Authorization":"Bearer ${MCP_AUTH_TOKEN}"}}}}),
            )?,
        )?
    }
    let _: Value = serde_json::from_slice(&private(&servers, 1024 * 1024)?)?;
    if !d.join("security.json").try_exists()? {
        sec::update(root, |_| Ok(()))?
    }
    sec::load(root)?;
    Ok(())
}

/// The deb owns the executable, never user state. Publish initial state as a
/// single directory and never silently repair a missing token or policy.
pub fn package_root(home: &Path) -> Result<PathBuf> {
    const FORMAT: &str = "termux-mcp-apt-1";
    ensure!(home.is_absolute(), "Private HOME required");
    let root = home.join(".termux-mcp");
    if !root.try_exists()? {
        let _guard = super::lock(&root)?;
        let stage = tempfile::Builder::new()
            .prefix(".termux-mcp-stage.")
            .tempdir_in(home)?;
        fs::set_permissions(stage.path(), Permissions::from_mode(0o700))?;
        save(
            &stage.path().join("installation.json"),
            &serde_json::to_vec(&json!({"format":FORMAT}))?,
        )?;
        provision_config(stage.path())?;
        rustix::fs::renameat_with(
            rustix::fs::CWD,
            stage.path(),
            rustix::fs::CWD,
            &root,
            rustix::fs::RenameFlags::NOREPLACE,
        )?;
        let _ = stage.keep();
    }
    let d = config(&root)?;
    let marker: Value = serde_json::from_slice(&private(&root.join("installation.json"), 4096)?)?;
    ensure!(
        marker["format"] == FORMAT,
        "Unrecognized ~/.termux-mcp; refusing to modify it"
    );
    private(&d.join("token"), 4096)?;
    private(&d.join("security.json"), 262144)?;
    sec::load(&root)?;
    Ok(root)
}

fn provision(root: &Path) -> Result<()> {
    provision_config(root)?;
    for (name, cmd) in LAUNCHERS {
        let p = root.join(name);
        let text = launcher(cmd)?;
        if !p.try_exists()? {
            executable(&p, text.as_bytes())?
        }
        ensure!(private(&p, 4096)? == text.as_bytes(), "Launcher changed")
    }
    Ok(())
}
fn registry(root: &Path) -> Result<Vec<Value>> {
    let file = config(root)?.join(REG);
    if !file.try_exists()? {
        return Ok(vec![]);
    }
    let entries: Vec<Value> = serde_json::from_slice(&private(&file, 131072)?)?;
    ensure!(
        entries.len() <= 256
            && entries
                .iter()
                .all(|v| v["path"].as_str().is_some_and(|s| s.starts_with('/'))
                    && v["id"].is_string()),
        "Invalid registry"
    );
    Ok(entries)
}
fn store(root: &Path, items: &[Value]) -> Result<()> {
    let b = serde_json::to_vec_pretty(items)?;
    ensure!(b.len() <= 131072, "Registry too large");
    save(&config(root)?.join(REG), &b)
}
fn verify(root: &Path) -> Result<Value> {
    private_dir(root)?;
    private_dir(&root.join("app"))?;
    let v: Value = serde_json::from_slice(&private(&root.join("installation.json"), 16384)?)?;
    ensure!(
        v["format"] == "termux-mcp-native-1"
            && v["id"].is_string()
            && v["sha256"] == digest(&private(&root.join(BIN), MAX)?),
        "Unknown or modified installation"
    );
    Ok(v)
}
fn distinct(root: &Path, dest: &Path) -> Result<()> {
    ensure!(
        !root.starts_with(dest) && !dest.starts_with(root),
        "Overlapping installs"
    );
    Ok(())
}
fn destination(dest: &str) -> Result<PathBuf> {
    let d = PathBuf::from(dest);
    ensure!(
        d.is_absolute()
            && d.file_name().is_some()
            && tm_core::resolve(Path::new("/"), dest)?.as_os_str() == d.as_os_str(),
        "Expected normalized absolute path"
    );
    let parent = d.parent().unwrap();
    ensure!(
        parent.canonicalize()?.as_os_str() == parent.as_os_str(),
        "Invalid installation parent"
    );
    for path in parent.ancestors() {
        let m = fs::symlink_metadata(path)?;
        let trusted = m.uid() == 0 || m.uid() == rustix::process::getuid().as_raw();
        ensure!(
            m.is_dir()
                && ((trusted && (m.mode() & 0o022 == 0 || m.mode() & 0o1000 != 0))
                    || (cfg!(target_os = "android")
                        && path.starts_with("/data")
                        && sec::android_scaffold(path)
                        && m.uid() == 1000
                        && m.gid() == 1000
                        && m.mode() & 2 == 0)),
            "Unsafe install parent"
        );
    }
    Ok(d)
}
pub fn create(root: Option<&Path>, dest: &str, name: Option<&str>) -> Result<()> {
    stage_copy(root, dest, name, None)
}

/// Explicit, non-destructive migration. Do not import a registry, executable,
/// script, cached result, or any file from the old application tree.
pub fn migrate(source: &str, dest: &str) -> Result<()> {
    let old = destination(source)?;
    let d = destination(dest)?;
    distinct(&old, &d)?;
    let _lock = super::lock(&old)?;
    let config = config(&old)?;
    let _security = sec::Lock::new(config.join(".mcptcl-security.lock"))?;
    let meta: Value = serde_json::from_slice(&private(&old.join("installation.json"), 65536)?)?;
    ensure!(
        meta["revision"]
            .as_str()
            .is_some_and(|s| s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            && meta["port"] == 6218,
        "Expected a Node installation using the default port"
    );
    let policy = sec::load(&old)?;
    let auth = private(&config.join("token"), 4096)?;
    let client = private(&config.join("servers.json"), 1048576)?;
    let checked: Value = serde_json::from_slice(&client)?;
    ensure!(checked.is_object(), "Invalid server configuration");
    let data = [
        ("token", auth),
        ("servers.json", client),
        ("security.json", serde_json::to_vec_pretty(&policy)?),
    ];
    stage_copy(None, dest, None, Some(&data))
}
fn stage_copy(
    root: Option<&Path>,
    dest: &str,
    name: Option<&str>,
    imported: Option<&[(&str, Vec<u8>)]>,
) -> Result<()> {
    let d = destination(dest)?;
    let _lock = super::lock(&d)?;
    ensure!(
        !d.try_exists()?
            && name.is_none_or(|s| s.len() <= 64
                && s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"-_".contains(&c))),
        "Invalid install target or alias"
    );
    let mut items = vec![];
    if let Some(root) = root {
        distinct(root, &d)?;
        items = registry(root)?;
        ensure!(
            items.len() < 256
                && !items
                    .iter()
                    .any(|v| v["path"] == dest || name.is_some_and(|n| v["name"] == n)),
            "Duplicate installation"
        );
    }
    let stage = tempfile::Builder::new()
        .prefix(".termux-mcp-stage.")
        .tempdir_in(d.parent().unwrap())?;
    let base = stage.path();
    fs::set_permissions(base, Permissions::from_mode(0o700))?;
    directory(&base.join("app"))?;
    let bin = fs::read(env::current_exe()?)?;
    executable(&base.join(BIN), &bin)?;
    let key = id();
    let meta = json!({"format":"termux-mcp-native-1","id":key,"sha256":digest(&bin),"port":6218});
    save(
        &base.join("installation.json"),
        &serde_json::to_vec_pretty(&meta)?,
    )?;
    if let Some(files) = imported {
        let dir = base.join("config");
        directory(&dir)?;
        for (name, data) in files {
            save(&dir.join(name), data)?;
        }
    }
    provision(base)?;
    verify(base)?;
    rustix::fs::renameat_with(
        rustix::fs::CWD,
        base,
        rustix::fs::CWD,
        &d,
        rustix::fs::RenameFlags::NOREPLACE,
    )?;
    let _ = stage.keep();
    if let Some(root) = root {
        items.push(json!({"name":name,"path":dest,"id":key}));
        store(root, &items)?
    }
    println!("Installed: {}", d.display());
    Ok(())
}
fn lookup(root: &Path, target: &str) -> Result<(PathBuf, Option<usize>, Vec<Value>)> {
    let items = registry(root)?;
    let idx = items
        .iter()
        .position(|v| v["name"] == target || v["path"] == target);
    let d = destination(
        idx.and_then(|n| items[n]["path"].as_str())
            .unwrap_or(target),
    )?;
    distinct(root, &d)?;
    Ok((d, idx, items))
}
pub fn setup(root: &Path, target: &str) -> Result<()> {
    let (d, index, items) = lookup(root, target)?;
    let _lock = super::lock(&d)?;
    let meta = verify(&d)?;
    ensure!(
        index.is_none_or(|i| items[i]["id"] == meta["id"]),
        "Installation changed"
    );
    provision(&d)
}
pub fn remove(root: &Path, target: &str) -> Result<()> {
    let (d, index, mut items) = lookup(root, target)?;
    let n = index.context("Unregistered copy")?;
    let _lock = super::lock(&d)?;
    let meta = verify(&d)?;
    ensure!(meta["id"] == items[n]["id"], "Installation changed");
    let config = config(&d)?;
    for (dir, allowed) in [
        (
            config.as_path(),
            &["servers.json", "token", "security.json"][..],
        ),
        (&d.join("app"), &["termux-mcp"][..]),
    ] {
        for e in fs::read_dir(dir)? {
            let file = e?;
            ensure!(
                file.file_name()
                    .to_str()
                    .is_some_and(|s| allowed.contains(&s)),
                "Unexpected file, refusing uninstall"
            );
            private(&file.path(), MAX)?;
        }
    }
    for (name, cmd) in LAUNCHERS {
        ensure!(
            private(&d.join(name), 4096)? == launcher(cmd)?.as_bytes(),
            "Launcher changed"
        );
    }
    sec::load(&d)?;
    for name in [
        "config/servers.json",
        "config/security.json",
        "config/token",
        BIN,
        "start",
        "client",
        "mcptcl",
        "installation.json",
    ] {
        private(&d.join(name), MAX)?;
    }
    for name in [
        "start",
        "client",
        "mcptcl",
        BIN,
        "config/servers.json",
        "config/security.json",
        "config/token",
        "installation.json",
    ] {
        fs::remove_file(d.join(name))?
    }
    fs::remove_dir(config)?;
    fs::remove_dir(d.join("app"))?;
    if fs::read_dir(&d)?.next().is_none() {
        fs::remove_dir(d)?
    }
    items.remove(n);
    store(root, &items)
}
pub fn upgrade(root: &Path) -> Result<()> {
    let mut meta = verify(root)?;
    let file = env::var_os("TERMUX_MCP_UPGRADE_FILE").context(
        "Set TERMUX_MCP_UPGRADE_FILE and TERMUX_MCP_UPGRADE_SHA256 to a verified native release",
    )?;
    let expected = env::var("TERMUX_MCP_UPGRADE_SHA256")?;
    let file = PathBuf::from(file);
    let m = fs::symlink_metadata(&file)?;
    ensure!(m.is_file() && m.len() <= MAX, "Invalid upgrade file");
    let bytes = fs::read(file)?;
    ensure!(
        bytes.len() as u64 <= MAX && bytes.starts_with(b"\x7fELF") && digest(&bytes) == expected,
        "Upgrade checksum mismatch"
    );
    let path = root.join(BIN);
    let previous = root.join(format!(".termux-mcp-previous.{}", id()));
    directory(&previous)?;
    executable(&previous.join("termux-mcp"), &private(&path, MAX)?)?;
    let metadata = root.join("installation.json");
    save(
        &previous.join("installation.json"),
        &private(&metadata, 16384)?,
    )?;
    let staged = previous.join("candidate");
    executable(&staged, &bytes)?;
    ensure!(
        std::process::Command::new(&staged)
            .arg("--version")
            .output()?
            .status
            .success(),
        "Incompatible executable"
    );
    fs::rename(staged, &path)?;
    meta["sha256"] = json!(expected);
    if let Err(e) = save(&metadata, &serde_json::to_vec_pretty(&meta)?) {
        fs::rename(previous.join("termux-mcp"), path)?;
        fs::rename(previous.join("installation.json"), metadata)?;
        return Err(e);
    }
    println!("Rollback: {}", previous.display());
    Ok(())
}
