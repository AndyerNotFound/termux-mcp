use super::Policy;
use anyhow::{Context, Result, ensure};
use rustix::{
    fs::{Mode, OFlags, open},
    process::getuid,
};
use std::{
    fs::{self, DirBuilder, File},
    io::{ErrorKind, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt},
    path::{Path, PathBuf},
};
const MAX: u64 = 256 * 1024;
pub fn private_dir(dir: &Path) -> Result<()> {
    let m = fs::symlink_metadata(dir)?;
    ensure!(
        dir.is_absolute()
            && dir.canonicalize()?.as_os_str() == dir.as_os_str()
            && m.is_dir()
            && m.uid() == getuid().as_raw()
            && m.mode() & 0o077 == 0,
        "Expected private directory"
    );
    Ok(())
}
pub fn private(path: &Path, max: u64) -> Result<Vec<u8>> {
    let f = File::from(
        open(
            path,
            OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK,
            Mode::empty(),
        )
        .map_err(std::io::Error::from)?,
    );
    let m = f.metadata()?;
    ensure!(
        m.is_file()
            && m.uid() == getuid().as_raw()
            && m.mode() & 0o077 == 0
            && m.nlink() == 1
            && m.len() <= max,
        "Invalid private file"
    );
    let mut bytes = Vec::new();
    f.take(max + 1).read_to_end(&mut bytes)?;
    ensure!(bytes.len() as u64 <= max, "Private file too large");
    Ok(bytes)
}
pub fn config(root: &Path) -> Result<PathBuf> {
    private_dir(root)?;
    let d = root.join("config");
    private_dir(&d)?;
    Ok(d)
}
pub fn load(root: &Path) -> Result<Policy> {
    let p = config(root)?.join("security.json");
    let b = match private(&p, MAX) {
        Ok(b) => b,
        Err(e)
            if e.downcast_ref::<std::io::Error>()
                .is_some_and(|i| i.kind() == ErrorKind::NotFound) =>
        {
            return Ok(Policy::default());
        }
        Err(e) => return Err(e),
    };
    let val: serde_json::Value = serde_json::from_slice(&b)?;
    ensure!(
        val["shizuku"].get("directory").is_some()
            && !val["shizuku"]
                .get("fingerprints")
                .is_some_and(|v| v.is_null()),
        "Invalid bridge"
    );
    let p: Policy = serde_json::from_slice(&b)?;
    p.validate()?;
    Ok(p)
}
pub struct Lock(PathBuf);
impl Lock {
    pub fn new(p: PathBuf) -> Result<Self> {
        DirBuilder::new()
            .mode(0o700)
            .create(&p)
            .context("Manager operation already active or directory unavailable")?;
        Ok(Self(p))
    }
}
impl Drop for Lock {
    fn drop(&mut self) {
        let _ = fs::remove_dir(&self.0);
    }
}
pub fn save(p: &Path, b: &[u8]) -> Result<()> {
    let dir = p.parent().context("Missing parent")?;
    let mut tmp = tempfile::Builder::new()
        .prefix(".mcptcl-")
        .tempfile_in(dir)?;
    tmp.write_all(b)?;
    tmp.as_file().sync_all()?;
    tmp.persist(p)?;
    File::open(dir)?.sync_all()?;
    Ok(())
}
pub fn update(root: &Path, change: impl FnOnce(&mut Policy) -> Result<()>) -> Result<()> {
    let dir = config(root)?;
    let _lock = Lock::new(dir.join(".mcptcl-security.lock"))?;
    let mut p = load(root)?;
    change(&mut p)?;
    p.validate()?;
    let data = serde_json::to_vec_pretty(&p)?;
    ensure!(data.len() as u64 <= MAX, "Policy too large");
    save(&dir.join("security.json"), &data)
}
