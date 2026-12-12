use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, Query, Request, State},
    http::{HeaderMap, StatusCode as Code, Uri, header},
    middleware::{self, Next},
    response::{
        IntoResponse, Response, Sse,
        sse::{Event, KeepAlive},
    },
    routing::{get, post},
};
use futures_util::stream;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    convert::Infallible,
    path::PathBuf,
    sync::{Arc, Mutex},
};
use subtle::ConstantTimeEq;
use tm_protocol::Peer;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
struct App {
    digest: [u8; 32],
    root: Option<PathBuf>,
    origins: Vec<String>,
    peers: Mutex<HashMap<String, Arc<Peer>>>,
    http_peers: Mutex<HashMap<String, HttpPeer>>,
    stop: CancellationToken,
    auth_enabled: bool,
}
struct HttpPeer {
    peer: Arc<Peer>,
    version: String,
    stop: CancellationToken,
}
struct Lease {
    app: Arc<App>,
    id: String,
    stop: CancellationToken,
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.stop.cancel();
        self.app.peers.lock().unwrap().remove(&self.id);
    }
}
async fn connect(State(app): State<Arc<App>>) -> Response {
    let id = tm_core::id();
    let (send, recv) = mpsc::channel::<String>(2);
    let stop = app.stop.child_token();
    {
        let mut peers = app.peers.lock().unwrap();
        if peers.len() >= 64 {
            return Code::SERVICE_UNAVAILABLE.into_response();
        }
        peers.insert(id.clone(), Peer::new(app.root.clone(), send, stop.clone()));
    }
    let endpoint = Event::default()
        .event("endpoint")
        .data(format!("/messages?sessionId={id}"));
    let lease = Lease { app, id, stop };
    let s = stream::unfold(
        (Some(endpoint), recv, lease),
        |(initial, mut recv, lease)| async move {
            let ev = if let Some(v) = initial {
                v
            } else {
                tokio::select! {biased;_=lease.stop.cancelled()=>return None,msg=recv.recv()=>Event::default().event("message").data(msg?)}
            };
            Some((Ok::<_, Infallible>(ev), (None, recv, lease)))
        },
    );
    Sse::new(s).keep_alive(KeepAlive::default()).into_response()
}
async fn post_message(
    State(app): State<Arc<App>>,
    Query(q): Query<HashMap<String, String>>,
    Json(v): Json<serde_json::Value>,
) -> Code {
    let Some(id) = q.get("sessionId") else {
        return Code::NOT_FOUND;
    };
    let peer = app.peers.lock().unwrap().get(id).cloned();
    match peer {
        None => Code::NOT_FOUND,
        Some(p) if p.accept(v.clone()) => Code::ACCEPTED,
        _ => Code::BAD_REQUEST,
    }
}
async fn streamable(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Json(msg): Json<serde_json::Value>,
) -> Response {
    let method = msg["method"].as_str().unwrap_or("");
    if msg["jsonrpc"] != "2.0" || method.is_empty() {
        return Code::BAD_REQUEST.into_response();
    }
    if let Some(id) = msg.get("id") {
        if !(id.is_string() || id.is_i64()) || method.starts_with("notifications/") {
            return Code::BAD_REQUEST.into_response();
        }
    } else if !method.starts_with("notifications/") {
        return Code::BAD_REQUEST.into_response();
    }
    if method == "initialize" {
        let id = tm_core::id();
        let stop = app.stop.child_token();
        let (send, _recv) = mpsc::channel::<String>(2);
        let peer = Peer::new(app.root.clone(), send, stop.clone());
        match peer.handle(&msg).await {
            Ok(result) => {
                let version = result["protocolVersion"]
                    .as_str()
                    .unwrap_or("2025-11-25")
                    .to_owned();
                let mut peers = app.http_peers.lock().unwrap();
                if peers.len() >= 64 {
                    return Code::SERVICE_UNAVAILABLE.into_response();
                }
                peers.insert(
                    id.clone(),
                    HttpPeer {
                        peer,
                        version: version.clone(),
                        stop,
                    },
                );
                return (
                    [
                        ("mcp-session-id", id),
                        ("mcp-protocol-version", version.clone()),
                    ],
                    Json(json!({"jsonrpc":"2.0","id":msg["id"],"result":result})),
                )
                    .into_response();
            }
            Err((code, message)) => return (
                Code::BAD_REQUEST,
                Json(
                    json!({"jsonrpc":"2.0","id":msg["id"],"error":{"code":code,"message":message}}),
                ),
            )
                .into_response(),
        }
    }
    let Some(id) = headers.get("mcp-session-id").and_then(|v| v.to_str().ok()) else {
        return Code::BAD_REQUEST.into_response();
    };
    let peer = app
        .http_peers
        .lock()
        .unwrap()
        .get(id)
        .map(|s| (s.peer.clone(), s.version.clone()));
    let Some((peer, version)) = peer else {
        return Code::NOT_FOUND.into_response();
    };
    if headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v != version)
    {
        return Code::BAD_REQUEST.into_response();
    }
    if method == "notifications/initialized" {
        peer.initialized();
        return Code::ACCEPTED.into_response();
    }
    if msg.get("id").is_none() {
        return Code::ACCEPTED.into_response();
    }
    match peer.handle(&msg).await {
        Ok(result) if msg.get("id").is_some() => (
            [("mcp-session-id", id.to_owned())],
            Json(json!({"jsonrpc":"2.0","id":msg["id"],"result":result})),
        )
            .into_response(),
        Ok(_) => Code::ACCEPTED.into_response(),
        Err((code, message)) => (
            Code::OK,
            Json(json!({"jsonrpc":"2.0","id":msg["id"],"error":{"code":code,"message":message}})),
        )
            .into_response(),
    }
}
async fn delete_session(State(app): State<Arc<App>>, headers: HeaderMap) -> Code {
    let Some(id) = headers.get("mcp-session-id").and_then(|v| v.to_str().ok()) else {
        return Code::BAD_REQUEST;
    };
    if let Some(session) = app.http_peers.lock().unwrap().remove(id) {
        session.stop.cancel();
        Code::NO_CONTENT
    } else {
        Code::NOT_FOUND
    }
}
fn allowed(h: &HeaderMap, origins: &[String]) -> bool {
    let host = h
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<axum::http::uri::Authority>().ok());
    h.get_all(header::HOST).iter().count() == 1
        && host.is_some_and(|a| matches!(a.host(), "127.0.0.1" | "localhost" | "[::1]"))
        && h.get_all(header::ORIGIN).iter().count() <= 1
        && h.get(header::ORIGIN)
            .is_none_or(|v| origins.iter().any(|o| o.as_bytes() == v.as_bytes()))
}
async fn auth(State(app): State<Arc<App>>, req: Request, next: Next) -> Response {
    let h = req.headers();
    if !allowed(h, &app.origins) {
        return Code::FORBIDDEN.into_response();
    }
    if app.auth_enabled
        && (h.get_all(header::AUTHORIZATION).iter().count() != 1
            || !h.get(header::AUTHORIZATION).is_some_and(|v| {
                bool::from(app.digest.ct_eq(Sha256::digest(v.as_bytes()).as_slice()))
            }))
    {
        return (
            Code::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer realm=\"termux-mcp\"")],
        )
            .into_response();
    }
    if app.stop.is_cancelled() {
        return Code::SERVICE_UNAVAILABLE.into_response();
    }
    next.run(req).await
}
pub async fn run<F>(
    root: Option<PathBuf>,
    token: String,
    port: u16,
    auth_enabled: bool,
    ready: impl FnOnce(u16) -> Result<F>,
) -> Result<()>
where
    F: Future<Output = ()> + Send + 'static,
{
    ensure!(
        token.len() >= 32 && token.bytes().all(|c| c.is_ascii_graphic()),
        "Invalid MCP_AUTH_TOKEN"
    );
    if let Some(r) = &root {
        tm_security::load(r).map_err(|_| anyhow::anyhow!("Invalid MCP configuration"))?;
    }
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
        .await
        .map_err(|e| anyhow::anyhow!("无法监听 127.0.0.1:{port}，{e}"))?;
    let port = listener.local_addr()?.port();
    let mut origins = ["localhost", "[::1]", "127.0.0.1"]
        .map(|s| format!("http://{s}:{port}"))
        .to_vec();
    for s in std::env::var("MCP_ALLOWED_ORIGINS")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let u = s.parse::<Uri>().context("Invalid origin")?;
        ensure!(
            matches!(u.scheme_str(), Some("http" | "https"))
                && !s.contains('@')
                && u.authority()
                    .is_some_and(|a| s == format!("{}://{a}", u.scheme_str().unwrap())),
            "Invalid origin"
        );
        origins.push(s.into())
    }
    let stop = CancellationToken::new();
    let app = Arc::new(App {
        root,
        digest: Sha256::digest(format!("Bearer {token}")).into(),
        origins,
        peers: Mutex::new(HashMap::new()),
        http_peers: Mutex::new(HashMap::new()),
        stop: stop.clone(),
        auth_enabled,
    });
    let router = Router::new()
        .route("/sse", get(connect))
        .route("/messages", post(post_message))
        .route(
            "/mcp",
            get(|| async { Code::METHOD_NOT_ALLOWED })
                .post(streamable)
                .delete(delete_session),
        )
        .layer(DefaultBodyLimit::max(2 * tm_core::LIMIT + 65536))
        .layer(middleware::from_fn_with_state(app.clone(), auth))
        .with_state(app.clone());
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    let shutdown = ready(port)?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = tokio::signal::ctrl_c() => (),
                _ = term.recv() => (),
                _ = shutdown => (),
            }
            stop.cancel();
        })
        .await?;
    Ok(())
}
#[test]
fn host_and_origin() {
    let mut h = HeaderMap::new();
    h.insert(header::HOST, "localhost:6218".parse().unwrap());
    assert!(allowed(&h, &[]));
    h.insert(header::ORIGIN, "https://untrusted.example".parse().unwrap());
    assert!(!allowed(&h, &[]));
    h.remove(header::ORIGIN);
    h.insert(header::HOST, "localhost.example".parse().unwrap());
    assert!(!allowed(&h, &[]));
}
