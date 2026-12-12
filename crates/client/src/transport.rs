use super::Config;
use anyhow::{Context, Result, bail, ensure};
use eventsource_stream::Eventsource;
use futures_util::{Stream, StreamExt};
use reqwest::{
    Client, Response, Url,
    header::{HeaderMap, HeaderName, HeaderValue},
};
use serde_json::{Value, json};
use std::{pin::Pin, process::Stdio, time::Duration};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, ChildStdout, Command},
    time::timeout,
};
use tokio_util::codec::{FramedRead, LinesCodec};
const MAX: usize = 32 * 1024 * 1024;
type Events = Pin<Box<dyn Stream<Item = Result<(String, String)>> + Send>>;
fn events(r: Response) -> Events {
    Box::pin(r.bytes_stream().eventsource().map(|v| {
        let e = v?;
        ensure!(e.data.len() <= MAX, "Frame too large");
        Ok((e.event, e.data))
    }))
}
async fn message(s: &mut Events, id: &Value) -> Result<Value> {
    while let Some(row) = s.next().await {
        let (kind, data) = row?;
        if kind != "message" || data.is_empty() {
            continue;
        }
        let v: Value = serde_json::from_str(&data)?;
        if v.get("id") == Some(id) {
            return Ok(v);
        }
    }
    bail!("No response")
}
struct Http {
    client: Client,
    url: Url,
    session: Option<HeaderValue>,
    sse: Option<Events>,
    auto: bool,
    version: Option<String>,
}
impl Http {
    async fn legacy(&mut self) -> Result<()> {
        let r = self
            .client
            .get(self.url.clone())
            .header("accept", "text/event-stream")
            .send()
            .await?;
        ensure!(r.status().is_success(), "SSE unavailable");
        let mut stream = events(r);
        while let Some(row) = stream.next().await {
            let (kind, data) = row?;
            if kind == "endpoint" {
                let u = self.url.join(&data)?;
                ensure!(
                    u.origin() == self.url.origin()
                        && u.username().is_empty()
                        && u.password().is_none(),
                    "Invalid endpoint"
                );
                self.url = u;
                self.sse = Some(stream);
                self.auto = false;
                return Ok(());
            }
        }
        bail!("No endpoint")
    }
    async fn send(&mut self, v: &Value) -> Result<Value> {
        let r = loop {
            let mut post = self
                .client
                .post(self.url.clone())
                .header("accept", "application/json, text/event-stream")
                .json(v);
            if let Some(s) = &self.session {
                post = post.header("mcp-session-id", s)
            }
            if let Some(s) = &self.version {
                post = post.header("mcp-protocol-version", s)
            }
            let r = post.send().await?;
            if self.auto && v["method"] == "initialize" && matches!(r.status().as_u16(), 404 | 405)
            {
                self.legacy().await?;
                continue;
            }
            break r;
        };
        ensure!(r.status().is_success(), "HTTP request failed");
        if self.sse.is_none() && v["method"] == "initialize" {
            self.session = r.headers().get("mcp-session-id").cloned();
        }
        if v.get("id").is_none() {
            return Ok(Value::Null);
        }
        if let Some(stream) = &mut self.sse {
            return message(stream, &v["id"]).await;
        }
        if r.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|s| s.starts_with("text/event-stream"))
        {
            return message(&mut events(r), &v["id"]).await;
        }
        let mut r = r;
        let mut data = vec![];
        while let Some(chunk) = r.chunk().await? {
            ensure!(data.len() + chunk.len() <= MAX, "Response too large");
            data.extend_from_slice(&chunk)
        }
        Ok(serde_json::from_slice(&data)?)
    }
}
enum Wire {
    Network(Http),
    Pipe(Child, FramedRead<ChildStdout, LinesCodec>),
}
pub struct Connection {
    wire: Wire,
    serial: u64,
    deadline: Duration,
}
impl Connection {
    pub async fn open(config: Config) -> Result<Self> {
        let connect = config.connect_timeout_ms.unwrap_or(15000);
        let time = config.timeout_ms.unwrap_or(330000);
        ensure!(
            (100..=60000).contains(&connect) && (1..=3600000).contains(&time),
            "Timeout out of range"
        );
        timeout(
            Duration::from_millis(connect),
            Self::initialize(config, time),
        )
        .await?
    }
    async fn initialize(config: Config, time: u64) -> Result<Self> {
        let wire = if let Some(address) = config.url {
            ensure!(
                config.command.is_none() && config.args.is_empty() && config.cwd.is_none(),
                "Conflicting transport options"
            );
            let url = Url::parse(&address)?;
            ensure!(
                matches!(url.scheme(), "http" | "https")
                    && url.username().is_empty()
                    && url.password().is_none(),
                "Invalid URL"
            );
            let mut headers = HeaderMap::new();
            for (name, value) in config.headers {
                let mut h = HeaderValue::from_str(&value)?;
                h.set_sensitive(true);
                headers.insert(HeaderName::from_bytes(name.as_bytes())?, h);
            }
            let client = Client::builder()
                .default_headers(headers)
                .redirect(reqwest::redirect::Policy::none())
                .no_proxy()
                .build()?;
            let mut h = Http {
                client,
                url,
                session: None,
                sse: None,
                auto: matches!(config.transport.as_deref(), None | Some("auto")),
                version: None,
            };
            match config.transport.as_deref() {
                Some("sse") => h.legacy().await?,
                None | Some("http" | "auto") => (),
                _ => bail!("Unknown transport"),
            };
            Wire::Network(h)
        } else {
            ensure!(
                config.transport.is_none() && config.headers.is_empty(),
                "Invalid stdio config"
            );
            let mut cmd = Command::new(config.command.context("Missing command")?);
            cmd.args(config.args)
                .env_remove("MCP_AUTH_TOKEN")
                .envs(config.env)
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            if let Some(d) = config.cwd {
                cmd.current_dir(d);
            }
            let mut child = cmd.spawn()?;
            let lines = FramedRead::new(
                child.stdout.take().unwrap(),
                LinesCodec::new_with_max_length(MAX),
            );
            Wire::Pipe(child, lines)
        };
        let mut c = Self {
            wire,
            serial: 0,
            deadline: Duration::from_millis(time),
        };
        let info=c.request("initialize",json!({"protocolVersion":"2025-11-25","clientInfo":{"name":"termux-llm","version":"1.0.0"},"capabilities":{}})).await?;
        let version = info["protocolVersion"]
            .as_str()
            .context("Missing protocol")?;
        ensure!(
            matches!(
                version,
                "2025-11-25" | "2025-06-18" | "2025-03-26" | "2024-11-05"
            ),
            "Unknown protocol"
        );
        if let Wire::Network(h) = &mut c.wire {
            h.version = Some(version.into())
        }
        c.send(json!({"jsonrpc":"2.0","method":"notifications/initialized"}))
            .await?;
        Ok(c)
    }
    async fn send(&mut self, v: Value) -> Result<Value> {
        match &mut self.wire {
            Wire::Network(h) => h.send(&v).await,
            Wire::Pipe(child, lines) => {
                let input = child.stdin.as_mut().context("Pipe closed")?;
                input.write_all(format!("{v}\n").as_bytes()).await?;
                if v.get("id").is_none() {
                    return Ok(Value::Null);
                }
                while let Some(row) = lines.next().await {
                    let msg: Value = serde_json::from_str(&row?)?;
                    if msg["id"] == v["id"] {
                        return Ok(msg);
                    }
                }
                bail!("No reply")
            }
        }
    }
    pub async fn request(&mut self, m: &str, params: Value) -> Result<Value> {
        self.serial += 1;
        let id = self.serial;
        let mut v = timeout(
            self.deadline,
            self.send(json!({"jsonrpc":"2.0","id":id,"method":m,"params":params})),
        )
        .await??;
        ensure!(
            v["jsonrpc"] == "2.0"
                && v["id"] == id
                && v["result"].is_object()
                && v.get("error").is_none(),
            "Invalid reply"
        );
        Ok(v["result"].take())
    }
    pub async fn list(&mut self) -> Result<Vec<Value>> {
        let mut args = json!({});
        let mut tools = vec![];
        for _ in 0..128 {
            let v = self.request("tools/list", args).await?;
            for tool in v["tools"].as_array().context("Invalid tools")? {
                ensure!(
                    tool["name"].is_string() && tools.len() < 10000,
                    "Invalid tool list"
                );
                tools.push(tool.clone());
            }
            let Some(next) = v["nextCursor"].as_str() else {
                return Ok(tools);
            };
            args = json!({"cursor":next});
        }
        bail!("Pagination limit")
    }
    pub async fn close(&mut self) {
        match &mut self.wire {
            Wire::Network(h) => {
                if let Some(session) = h.session.take() {
                    let _ = h
                        .client
                        .delete(h.url.clone())
                        .header("mcp-session-id", session)
                        .header(
                            "mcp-protocol-version",
                            h.version.as_deref().unwrap_or("2025-11-25"),
                        )
                        .timeout(Duration::from_secs(5))
                        .send()
                        .await;
                }
            }
            Wire::Pipe(child, _) => {
                child.stdin.take();
                if timeout(Duration::from_secs(1), child.wait()).await.is_err() {
                    let _ = child.kill().await;
                }
            }
        }
    }
}
