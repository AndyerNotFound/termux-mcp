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
    if h.get_all(header::AUTHORIZATION).iter().count() != 1
        || !h
            .get(header::AUTHORIZATION)
            .is_some_and(|v| bool::from(app.digest.ct_eq(Sha256::digest(v.as_bytes()).as_slice())))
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
pub async fn run(root: Option<PathBuf>, token: String, port: u16) -> Result<()> {
    ensure!(
        token.len() >= 32 && token.bytes().all(|c| c.is_ascii_graphic()),
        "Invalid MCP_AUTH_TOKEN"
    );
    if let Some(r) = &root {
        tm_security::load(r).map_err(|_| anyhow::anyhow!("Invalid MCP configuration"))?;
    }
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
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
        stop: stop.clone(),
    });
    let router = Router::new()
        .route("/sse", get(connect))
        .route("/messages", post(post_message))
        .layer(DefaultBodyLimit::max(2 * tm_core::LIMIT + 65536))
        .layer(middleware::from_fn_with_state(app.clone(), auth))
        .with_state(app.clone());
    if app.root.is_none() {
        eprintln!("Termux MCP listening at http://127.0.0.1:{port}/sse");
    }
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            tokio::select! {_=tokio::signal::ctrl_c()=>(),_=term.recv()=>()}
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
