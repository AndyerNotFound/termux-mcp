mod transport;
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    env,
    path::{Path, PathBuf},
};
use transport::Connection;
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Config {
    url: Option<String>,
    transport: Option<String>,
    command: Option<String>,
    cwd: Option<String>,
    timeout_ms: Option<u64>,
    connect_timeout_ms: Option<u64>,
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    env: BTreeMap<String, String>,
}
fn public(server: &str, tool: &str) -> String {
    let clean = |s: &str, n: usize| {
        s.encode_utf16()
            .take(n)
            .map(|x| {
                if x < 128 && ((x as u8).is_ascii_alphanumeric() || x == 45 || x == 95) {
                    x as u8 as char
                } else {
                    '_'
                }
            })
            .collect::<String>()
    };
    let digest = format!("{:x}", Sha256::digest(json!([server, tool]).to_string()));
    format!(
        "{}__{}__{}",
        clean(server, 18),
        clean(tool, 24),
        &digest[..16]
    )
}
fn load(root: Option<&Path>) -> Result<BTreeMap<String, Config>> {
    let bytes = if let Some(root) = root {
        tm_security::private(
            &tm_security::config(root)?.join("servers.json"),
            1024 * 1024,
        )?
    } else {
        let path = env::var_os("MCP_SERVERS_FILE")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env::var_os("HOME").unwrap_or_default()).join(".mcp_servers.json")
            });
        if !path.try_exists()? {
            return Ok(Default::default());
        }
        std::fs::read(path)?
    };
    let v: Value = serde_json::from_slice(&bytes)?;
    let source = v
        .get("servers")
        .or_else(|| v.get("mcpServers"))
        .unwrap_or(&v);
    Ok(serde_json::from_value(source.clone())?)
}
fn expand(config: &mut Config, token: Option<&str>) -> Result<()> {
    let vars = regex::Regex::new(r"\$\{([^}]+)\}")?;
    for v in config.headers.values_mut().chain(config.env.values_mut()) {
        let mut next = String::new();
        let mut start = 0;
        for cap in vars.captures_iter(v) {
            let m = cap.get(0).unwrap();
            next.push_str(&v[start..m.start()]);
            let val = match &cap[1] {
                "MCP_AUTH_TOKEN" if token.is_some() => token.unwrap().to_owned(),
                k => env::var(k)?,
            };
            ensure!(!val.is_empty(), "Missing variable");
            next.push_str(&val);
            start = m.end();
        }
        next.push_str(&v[start..]);
        *v = next;
    }
    Ok(())
}
struct Found {
    server: String,
    name: String,
    public: String,
    definition: Value,
    index: usize,
}
async fn perform(
    args: &[&str],
    root: Option<&Path>,
    token: Option<&str>,
    connections: &mut Vec<Connection>,
) -> Result<bool> {
    let servers = load(root)?;
    if args == ["servers"] {
        for name in servers.keys() {
            println!("{name}")
        }
        return Ok(true);
    }
    let (requested, input) = match args {
        ["list"] => (None, json!({})),
        ["call", name] => (Some(*name), json!({})),
        ["call", name, input] => (Some(*name), serde_json::from_str(input)?),
        _ => bail!("Usage"),
    };
    ensure!(input.is_object(), "Object required");
    let explicit = requested.and_then(|s| s.split_once("::"));
    let mut found = vec![];
    let mut complete = true;
    for (name, mut config) in servers {
        if explicit.is_some_and(|(s, _)| s != name) {
            continue;
        }
        expand(&mut config, token)?;
        let Ok(mut c) = Connection::open(config).await else {
            complete = false;
            continue;
        };
        let list = c.list().await;
        let index = connections.len();
        connections.push(c);
        let Ok(tools) = list else {
            complete = false;
            continue;
        };
        for mut t in tools {
            let tool = t["name"].as_str().unwrap().to_owned();
            let public = public(&name, &tool);
            let mut schema = t["inputSchema"].take();
            if let Some(obj) = schema.as_object_mut() {
                obj.remove("$schema");
            }
            let definition = json!({"type":"function","function":{"name":public,"description":format!("[{name}] {}",t["description"].as_str().unwrap_or(&tool)),"parameters":schema}});
            found.push(Found {
                server: name.clone(),
                index,
                name: tool,
                public,
                definition,
            });
        }
    }
    let Some(q) = requested else {
        println!(
            "{}",
            json!(found.into_iter().map(|v| v.definition).collect::<Vec<_>>())
        );
        return Ok(complete);
    };
    let matches = found
        .iter()
        .filter(|v| {
            if let Some((s, n)) = explicit {
                s == v.server && n == v.name
            } else {
                q == v.public || q == v.name
            }
        })
        .collect::<Vec<_>>();
    ensure!(
        matches.len() == 1 && (complete || matches[0].public == q),
        "Missing or ambiguous tool"
    );
    let tool = matches[0];
    let result = connections[tool.index]
        .request("tools/call", json!({"name":tool.name,"arguments":input}))
        .await?;
    serde_json::from_value::<rmcp::model::CallToolResult>(result.clone())?;
    let mut texts = vec![];
    for item in result["content"].as_array().context("No content")? {
        let s = match item["type"].as_str() {
            Some("text") => item["text"].as_str().unwrap_or("").to_owned(),
            Some("image") => format!(
                "[image: {} base64 characters]",
                item["data"].as_str().unwrap_or("").len()
            ),
            Some("resource") => item["resource"].to_string(),
            _ => item.to_string(),
        };
        if !s.is_empty() {
            texts.push(s)
        }
    }
    if texts.is_empty() {
        texts.push(
            result
                .get("structuredContent")
                .map_or("(工具无文本输出)".into(), Value::to_string),
        )
    }
    println!("{}", texts.join("\n"));
    Ok(result["isError"] != true)
}
pub async fn run(args: &[&str], root: Option<&Path>, token: Option<&str>) -> Result<bool> {
    let mut connections = vec![];
    let result = perform(args, root, token, &mut connections).await;
    for c in &mut connections {
        c.close().await
    }
    result.map_err(|_|anyhow::anyhow!("MCP client failed; check configuration, tool name and connection. No tool call was retried."))
}
#[test]
fn qualified() {
    assert!(public("a", "foo").starts_with("a__foo__"));
    assert_ne!(public("a.", "b"), public("a_", "b"));
    assert!(public(&"n".repeat(30), &"t".repeat(30)).len() <= 64)
}
