//! Keep a live descriptor for each operation. No user-controlled component is
//! followed from the process cwd, including the final component on mutations.
use anyhow::{Context, Result, ensure};
use rustix::fs::{Mode, OFlags, open};
use std::{
    fs::{self, File, Metadata},
    io::ErrorKind,
    os::{fd::AsRawFd, unix::fs::MetadataExt},
    path::{Path, PathBuf},
};
pub fn fd(f: &File) -> PathBuf {
    format!("/proc/self/fd/{}", f.as_raw_fd()).into()
}
fn pin(path: &Path, logical: &Path, dir: bool) -> Result<File> {
    let mut flags = OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC;
    if dir {
        flags |= OFlags::DIRECTORY;
    }
    let f = File::from(open(path, flags, Mode::empty()).map_err(std::io::Error::from)?);
    let m = f.metadata()?;
    ensure!(
        fs::read_link(fd(&f))?.as_os_str() == logical.as_os_str()
            && (if dir {
                m.is_dir()
            } else {
                m.is_file() && m.nlink() == 1
            }),
        "MCP_ACCESS_DENIED"
    );
    if dir && !(cfg!(target_os = "android") && matches!(logical.to_str(), Some("/" | "/data"))) {
        for marker in ["installation.json", "rish_shizuku.dex"] {
            ensure!(
                matches!(fs::symlink_metadata(fd(&f).join(marker)),Err(e) if e.kind()==ErrorKind::NotFound),
                "MCP_ACCESS_DENIED"
            );
        }
    }
    Ok(f)
}
fn exact(parent: &File, path: &Path) -> Result<()> {
    let Some(name) = path.file_name() else {
        return Ok(());
    };
    if cfg!(target_os = "android") && path.parent().is_some_and(android_scaffold) {
        return Ok(());
    }
    for item in fs::read_dir(fd(parent))?.take(10000) {
        if item?.file_name() == name {
            return Ok(());
        }
    }
    anyhow::bail!("MCP_ACCESS_DENIED")
}
pub fn android_scaffold(p: &Path) -> bool {
    matches!(
        p.to_str(),
        Some(
            "/" | "/data"
                | "/data/data"
                | "/data/local"
                | "/data/user"
                | "/data/user_de"
                | "/storage"
                | "/storage/emulated"
        )
    ) || (matches!(
        p.parent().and_then(Path::to_str),
        Some("/data/user" | "/data/user_de")
    ) && p
        .file_name()
        .is_some_and(|s| s.as_encoded_bytes().iter().all(u8::is_ascii_digit)))
}
pub fn directory(path: &Path) -> Result<File> {
    ensure!(path.is_absolute(), "Absolute directory required");
    let mut logical = PathBuf::from("/");
    let mut parent = pin(&logical, &logical, true)?;
    for name in path.iter().skip(1) {
        logical.push(name);
        let child = pin(&fd(&parent).join(name), &logical, true)?;
        exact(&parent, &logical)?;
        parent = child;
    }
    Ok(parent)
}
pub struct Entry {
    pub parent: File,
    pub at: PathBuf,
    pub path: PathBuf,
    pub old: Option<Metadata>,
    pub handle: Option<File>,
}
fn snapshot(p: &Path) -> Result<Option<Metadata>> {
    match fs::symlink_metadata(p) {
        Ok(m) => Ok(Some(m)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.into()),
    }
}
fn identity(m: &Metadata) -> (u64, u64, u64, i64, i64, i64, i64, u64) {
    (
        m.dev(),
        m.ino(),
        m.len(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec(),
        m.nlink(),
    )
}
impl Entry {
    pub fn new(path: &Path) -> Result<Self> {
        let parent = directory(path.parent().unwrap_or(Path::new("/")))?;
        let at = fd(&parent).join(
            path.file_name()
                .unwrap_or_else(|| std::ffi::OsStr::new(".")),
        );
        let old = snapshot(&at)?;
        let handle = if let Some(m) = &old {
            exact(&parent, path)?;
            let f = pin(&at, path, m.is_dir())?;
            ensure!(identity(m) == identity(&f.metadata()?), "MCP_ACCESS_DENIED");
            Some(f)
        } else {
            None
        };
        Ok(Self {
            parent,
            at,
            path: path.into(),
            old,
            handle,
        })
    }
    pub fn pinned(&self) -> Result<PathBuf> {
        Ok(fd(self.handle.as_ref().context("File not found")?))
    }
    pub fn unchanged(&self) -> Result<()> {
        ensure!(
            snapshot(&self.at)?.as_ref().map(identity) == self.old.as_ref().map(identity)
                && fs::read_link(fd(&self.parent))? == self.path.parent().unwrap_or(Path::new("/")),
            "File changed during operation"
        );
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_aliases() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join("x");
        fs::write(&f, b"x").unwrap();
        assert!(Entry::new(&f).is_ok());
        let link = d.path().join("l");
        std::os::unix::fs::symlink(&f, &link).unwrap();
        assert!(Entry::new(&link).is_err());
        fs::hard_link(&f, d.path().join("h")).unwrap();
        assert!(Entry::new(&f).is_err());
    }
}
