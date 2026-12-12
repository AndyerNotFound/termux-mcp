//! Compatibility adapter for the 2024/2025 two-endpoint SSE transport.
use rmcp::model::ClientJsonRpcMessage;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU8, Ordering},
    },
};
use tm_tools::Session;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

pub struct Peer {
    tools: Session,
    phase: AtomicU8,
    requests: Mutex<HashMap<String, CancellationToken>>,
    out: mpsc::Sender<String>,
    stop: CancellationToken,
}
impl Peer {
    pub fn new(
        root: Option<PathBuf>,
        out: mpsc::Sender<String>,
        stop: CancellationToken,
    ) -> Arc<Self> {
        Arc::new(Self {
            tools: Session::new(root),
            out,
            stop,
            phase: AtomicU8::new(0),
            requests: Mutex::new(HashMap::new()),
        })
    }
    pub fn accept(self: &Arc<Self>, msg: Value) -> bool {
        if msg["jsonrpc"] != "2.0" || !msg["method"].is_string() {
            return false;
        }
        let id = msg.get("id");
        let method = msg["method"].as_str().unwrap();
        let params = &msg["params"];
        if id.is_none() {
            match method {
                "notifications/initialized" => {
                    let _ = self
                        .phase
                        .compare_exchange(1, 2, Ordering::SeqCst, Ordering::SeqCst);
                }
                "notifications/cancelled" => {
                    if let Some(t) = self
                        .requests
                        .lock()
                        .unwrap()
                        .get(&params["requestId"].to_string())
                    {
                        t.cancel();
                    }
                }
                _ => (),
            }
            return true;
        }
        if !msg["id"].is_string() && !msg["id"].is_i64() {
            return false;
        }
        let key = msg["id"].to_string();
        let cancel = self.stop.child_token();
        {
            let mut active = self.requests.lock().unwrap();
            if active.len() >= 8 || active.contains_key(&key) {
                return false;
            }
            active.insert(key.clone(), cancel.clone());
        }
        let peer = self.clone();
        tokio::spawn(async move {
            let result =
                tokio::select! {biased;_=cancel.cancelled()=>None,v=peer.handle(&msg)=>Some(v)};
            if let Some(v) = result {
                let mut reply = json!({"jsonrpc":"2.0","id":msg["id"]});
                match v {
                    Ok(r) => reply["result"] = r,
                    Err((code, message)) => reply["error"] = json!({"code":code,"message":message}),
                };
                tokio::select! {_=cancel.cancelled()=>(),_=peer.out.send(reply.to_string())=>()}
            }
            peer.requests.lock().unwrap().remove(&key);
        });
        true
    }
    pub async fn handle(&self, msg: &Value) -> Result<Value, (i32, &'static str)> {
        let m = msg["method"].as_str().unwrap();
        let p = &msg["params"];
        if !matches!(m, "initialize" | "ping" | "tools/list" | "tools/call") {
            return Err((-32601, "Method not found"));
        }
        serde_json::from_value::<ClientJsonRpcMessage>(msg.clone())
            .map_err(|_| (-32602, "Invalid params"))?;
        match m {
            "initialize" => {
                self.phase
                    .compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst)
                    .map_err(|_| (-32600, "Already initialized"))?;
                let version = p["protocolVersion"]
                    .as_str()
                    .filter(|v| matches!(*v, "2024-11-05" | "2025-03-26" | "2025-06-18"))
                    .unwrap_or("2025-11-25");
                Ok(
                    json!({"protocolVersion":version,"capabilities":{"tools":{}},"serverInfo":{"name":"termux","version":"2.0.0"}}),
                )
            }
            "ping" => Ok(json!({})),
            _ if self.phase.load(Ordering::SeqCst) != 2 => Err((-32002, "Not initialized")),
            "tools/list" => self
                .tools
                .list()
                .map_err(|_| (-32603, "Configuration unavailable")),
            _ => Ok(self
                .tools
                .call(
                    p["name"].as_str().ok_or((-32602, "Missing name"))?,
                    p.get("arguments").cloned().unwrap_or_else(|| json!({})),
                )
                .await),
        }
    }
    pub fn initialized(&self) {
        let _ = self
            .phase
            .compare_exchange(1, 2, Ordering::SeqCst, Ordering::SeqCst);
    }
}
