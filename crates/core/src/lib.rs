use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::{Component, Path, PathBuf};

pub const LIMIT: usize = 8 * 1024 * 1024;
pub const BASE: &str = "/storage/emulated/0/Download/Termux";
pub fn id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}
pub fn resolve(base: &Path, value: &str) -> Result<PathBuf> {
    ensure!(
        base.is_absolute()
            && !value.is_empty()
            && value.len() <= 4096
            && !value.bytes().any(|c| c.is_ascii_control()),
        "Invalid MCP path"
    );
    let mut p = PathBuf::new();
    for c in base.join(value).components() {
        match c {
            Component::ParentDir => {
                p.pop();
            }
            Component::CurDir => (),
            _ => p.push(c),
        }
    }
    ensure!(p.as_os_str().len() <= 4096, "Invalid MCP path");
    Ok(p)
}
pub fn envelope(text: impl Into<String>, error: bool, data: Value) -> Value {
    let mut result = json!({"content":[{"type":"text","text":text.into()}],"isError":error});
    if !data.is_null() {
        result["structuredContent"] = data;
    }
    result
}
pub fn failure(code: &str) -> Value {
    envelope(format!("Error: {code}"), true, json!({"error_code":code}))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paths() {
        assert_eq!(
            resolve(Path::new("/abc"), "../../def").unwrap(),
            Path::new("/def")
        );
        assert!(resolve(Path::new("/"), "a\nb").is_err());
    }
}
