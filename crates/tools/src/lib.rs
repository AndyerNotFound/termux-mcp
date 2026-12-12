use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    path::PathBuf,
    sync::{Arc, LazyLock, Mutex},
};
use tm_core::{envelope, failure};
use tm_execution::Jobs;
use tm_security::{Policy, Rule};

struct Tool {
    managed: bool,
    definition: Value,
    schema: jsonschema::Validator,
}
static CONTRACT: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../contract.json")).expect("static contract")
});
static TOOLS: LazyLock<Vec<Tool>> = LazyLock::new(|| {
    let mut result = Vec::new();
    for (mode, managed) in [("legacy", false), ("managed", true)] {
        for t in CONTRACT[mode].as_array().unwrap() {
            let mut schema = t["inputSchema"].clone();
            normalize(&mut schema);
            result.push(Tool {
                managed,
                definition: t.clone(),
                schema: jsonschema::draft7::new(&schema).expect("static schema"),
            });
        }
    }
    result
});
// JSON Schema's ECMAScript NUL escape is not accepted by all validators.
fn normalize(v: &mut Value) {
    match v {
        Value::Object(map) => {
            for (k, v) in map {
                if k == "pattern" && v == r"^[^\0]+$" {
                    *v = json!(r"^[^\u0000]+$")
                } else {
                    normalize(v)
                }
            }
        }
        Value::Array(a) => a.iter_mut().for_each(normalize),
        _ => (),
    }
}

pub struct Session {
    root: Option<PathBuf>,
    state: Mutex<Option<(Arc<Policy>, Arc<Jobs>)>>,
}
impl Session {
    pub fn new(root: Option<PathBuf>) -> Self {
        Self {
            root,
            state: Mutex::new(None),
        }
    }
    fn refresh(&self) -> Result<(Arc<Policy>, Arc<Jobs>)> {
        let mut state = self.state.lock().unwrap();
        let policy = if let Some(r) = &self.root {
            match tm_security::load(r) {
                Ok(p) => p,
                Err(_) => {
                    if let Some((_, jobs)) = state.take() {
                        jobs.close();
                    }
                    anyhow::bail!("Invalid security configuration")
                }
            }
        } else {
            let mut p = Policy::default();
            p.rules.push(Rule {
                path: "/".into(),
                mode: "600".into(),
            });
            p
        };
        if let Some((p, j)) = state.as_ref() {
            if **p == policy {
                return Ok((p.clone(), j.clone()));
            }
            j.close()
        }
        let pair = (Arc::new(policy), Arc::new(Jobs::default()));
        *state = Some(pair.clone());
        Ok(pair)
    }
    fn available<'a>(&self, p: &'a Policy) -> impl Iterator<Item = &'static Tool> + 'a + use<'a> {
        let managed = self.root.is_some();
        TOOLS.iter().filter(move |t| {
            t.managed == managed
                && (!managed || p.execution.tools.iter().any(|n| t.definition["name"] == *n))
        })
    }
    pub fn list(&self) -> Result<Value> {
        let (p, _) = self.refresh()?;
        Ok(json!({"tools":self.available(&p).map(|t|&t.definition).collect::<Vec<_>>()}))
    }
    pub async fn call(&self, name: &str, args: Value) -> Value {
        let Ok((p, jobs)) = self.refresh() else {
            return failure("CONFIGURATION_ERROR");
        };
        let Some(t) = self.available(&p).find(|t| t.definition["name"] == name) else {
            return envelope(
                "Tool not available in managed MCP",
                true,
                json!({"error_code":"TOOL_DISABLED"}),
            );
        };
        if !t.schema.is_valid(&args) {
            return failure("INVALID_REQUEST");
        }
        let result = match name {
            "file" => tm_filesystem::call(self.root.clone(), p.clone(), args)
                .await
                .map(|s| envelope(s, false, Value::Null)),
            "check_environment" => check(&args),
            _ => {
                jobs.call(
                    self.root.clone(),
                    p.clone(),
                    name,
                    args,
                    &CONTRACT["actions"],
                )
                .await
            }
        };
        if p.log_level == "debug" && result.is_ok() {
            tracing::info!(event = "request_ok")
        }
        result.unwrap_or_else(|e| {
            let s = e.to_string();
            if matches!(p.log_level.as_str(), "debug" | "warn") {
                tracing::warn!(event = "request_failed")
            }
            if s == "MCP_ACCESS_DENIED" && name == "file" {
                return envelope("Error: MCP path access denied", true, Value::Null);
            }
            if s.len() <= 64 && s.bytes().all(|b| b.is_ascii_uppercase() || b == b'_') {
                failure(&s)
            } else {
                failure("BACKEND_ERROR")
            }
        })
    }
}
impl Drop for Session {
    fn drop(&mut self) {
        if let Ok(Some((_, j))) = self.state.get_mut() {
            j.close()
        }
    }
}
fn check(a: &Value) -> Result<Value> {
    let name = a["tool"].as_str().unwrap_or_default();
    ensure!(!name.is_empty(), "INVALID_REQUEST");
    let ok = tm_execution::executable(name).is_some();
    let pkg = match name {
        "node" => "nodejs",
        "adb" => "android-tools",
        s => s,
    };
    Ok(envelope(
        if ok {
            format!("✅ {name} is installed.")
        } else {
            format!("❌ {name} not found.\n建议: pkg install {pkg}")
        },
        !ok,
        Value::Null,
    ))
}
#[test]
fn contract_compiles() {
    assert_eq!(TOOLS.len(), 7);
    let mut p = Policy::default();
    p.execution.tools = tm_security::TOOLS.map(String::from).to_vec();
    let s = Session::new(Some("/unused".into()));
    assert_eq!(s.available(&p).count(), 4);
    for t in TOOLS.iter() {
        if t.definition["name"] == "shell" {
            assert!(t.schema.is_valid(&json!({"command":"true"})));
            assert!(!t.schema.is_valid(&json!({"command":"\0"})));
        }
    }
}
