mod anchor;
mod state;
pub use anchor::*;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
pub use state::*;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use tm_core::resolve;

pub const TOOLS: [&str; 4] = ["file", "shell", "git", "test"];
pub const GRANTS: [&str; 4] = ["read", "write", "remote", "destructive"];
macro_rules! record{($name:ident {$($(#[$attr:meta])* $key:ident:$ty:ty),*})=>{
#[derive(Serialize,Deserialize,Clone,PartialEq,Eq,Debug)]
#[serde(deny_unknown_fields,rename_all="camelCase")]
pub struct $name{$($(#[$attr])* pub $key:$ty),*}
}}
record!(Policy{version:u8,rules:Vec<Rule>,shizuku:Bridge,log_level:String,#[serde(default)] execution:Execution,#[serde(default="auth_default",skip_serializing_if="auth_is_enabled")] auth_enabled:bool});
fn auth_is_enabled(enabled: &bool) -> bool {
    *enabled
}
fn auth_default() -> bool {
    true
}
record!(Rule {
    path: PathBuf,
    mode: String
});
record!(Bridge{directory:Option<PathBuf>,enabled:bool,#[serde(skip_serializing_if="Option::is_none")] fingerprints:Option<Fingerprints>});
record!(Fingerprints {
    rish: String,
    dex: String
});
record!(Execution{tools:Vec<String>,git:Vec<String>,remotes:Vec<Remote>,intercept:Vec<String>});
record!(Remote {
    cwd: PathBuf,
    name: String,
    url: String
});
impl Default for Execution {
    fn default() -> Self {
        Self {
            tools: vec!["file".into()],
            git: vec![],
            remotes: vec![],
            intercept: vec![],
        }
    }
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            version: 1,
            rules: vec![],
            shizuku: Bridge {
                directory: None,
                enabled: false,
                fingerprints: None,
            },
            log_level: "warn".into(),
            execution: Execution::default(),
            auth_enabled: true,
        }
    }
}
fn canonical(p: &Path) -> bool {
    p.is_absolute()
        && p.to_str().is_some_and(|s| {
            resolve(Path::new("/"), s).is_ok_and(|v| v.as_os_str() == p.as_os_str())
        })
}
fn unique(v: &[String]) -> bool {
    v.iter().collect::<HashSet<_>>().len() == v.len()
}
impl Policy {
    pub fn validate(&self) -> Result<()> {
        let e = &self.execution;
        let b = &self.shizuku;
        ensure!(
            self.version == 1
                && matches!(self.log_level.as_str(), "off" | "warn" | "debug" | "error"),
            "Invalid configuration"
        );
        let mut paths = HashSet::new();
        ensure!(
            self.rules.len() <= 1024
                && self.rules.iter().all(|r| canonical(&r.path)
                    && paths.insert(&r.path)
                    && matches!(r.mode.as_str(), "000" | "400" | "600")),
            "Invalid ACL"
        );
        ensure!(
            b.directory.as_deref().is_none_or(canonical)
                && (!b.enabled || b.fingerprints.is_some())
                && b.fingerprints.as_ref().is_none_or(|f| b.directory.is_some()
                    && [&f.rish, &f.dex].iter().all(|s| s.len() == 64
                        && s.bytes()
                            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()))),
            "Invalid bridge"
        );
        for (v, valid) in [(&e.tools, TOOLS), (&e.git, GRANTS)] {
            ensure!(
                unique(v) && v.iter().all(|s| valid.contains(&s.as_str())),
                "Invalid permissions"
            );
        }
        ensure!(
            unique(&e.intercept)
                && e.intercept.len() <= 64
                && e.intercept.iter().all(|s| !s.is_empty()
                    && s.trim() == s
                    && s.chars().count() <= 256
                    && !s.bytes().any(|c| c.is_ascii_control())),
            "Invalid intercept rules"
        );
        if !e.remotes.is_empty() {
            let name = regex::Regex::new(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$")?;
            let url = regex::Regex::new(
                r"^https://[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]{1,5})?(?:/[A-Za-z0-9_-][A-Za-z0-9._-]*)+$",
            )?;
            let mut seen = HashSet::new();
            ensure!(
                e.remotes.len() <= 64
                    && e.remotes.iter().all(|r| canonical(&r.cwd)
                        && seen.insert((&r.cwd, &r.name))
                        && name.is_match(&r.name)
                        && r.url.len() <= 1024
                        && url.is_match(&r.url)),
                "Invalid Git destination"
            );
        }
        Ok(())
    }
    pub fn protected(&self, root: &Path, p: &Path) -> bool {
        [
            Path::new("/proc"),
            Path::new("/sys"),
            Path::new("/dev"),
            root,
        ]
        .iter()
        .any(|r| p.starts_with(r))
            || self
                .shizuku
                .directory
                .as_ref()
                .is_some_and(|r| p.starts_with(r))
            || std::env::var_os("PREFIX")
                .is_some_and(|r| Path::new(&r).is_absolute() && p.starts_with(r))
            || p.iter().any(|v| {
                let s = v.to_string_lossy().to_ascii_lowercase();
                matches!(
                    s.as_str(),
                    "installation.json" | "rish" | "rish_shizuku.dex"
                ) || [
                    ".mcp-write-",
                    ".mcptcl-",
                    ".termux-mcp-stage.",
                    ".termux-mcp-previous.",
                    ".l2s.",
                ]
                .iter()
                .any(|x| s.starts_with(x))
            })
    }
    pub fn allows(&self, root: &Path, p: &Path, write: bool) -> bool {
        !self.protected(root, p)
            && (!write || p.parent().is_some())
            && self
                .rules
                .iter()
                .filter(|r| p.starts_with(&r.path))
                .max_by_key(|r| r.path.as_os_str().len())
                .is_some_and(|r| r.mode == "600" || (!write && r.mode == "400"))
    }
    pub fn check(&self, root: &Path, p: &Path, write: bool) -> Result<()> {
        ensure!(self.allows(root, p, write), "MCP_ACCESS_DENIED");
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn scoped() {
        let mut p = Policy::default();
        let r = Path::new("/app");
        assert!(!p.allows(r, Path::new("/data"), false));
        for (path, mode) in [("/", "600"), ("/d", "000"), ("/d/x", "400")] {
            p.rules.push(Rule {
                path: path.into(),
                mode: mode.into(),
            })
        }
        p.validate().unwrap();
        for path in ["/app/c", "/d/a", "/proc/self", "/d/x/rish"] {
            assert!(!p.allows(r, Path::new(path), false));
        }
        assert!(p.allows(r, Path::new("/d/x"), false));
        assert!(!p.allows(r, Path::new("/d/x"), true));
        assert!(p.allows(r, Path::new("/db"), true));
        p.rules.push(p.rules[0].clone());
        assert!(p.validate().is_err());
    }
}
