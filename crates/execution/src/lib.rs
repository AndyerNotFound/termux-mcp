mod git;
mod process;
mod runner;
mod select;
use anyhow::{Context, Result, ensure};
use process::{Shared, Work};
pub use process::{executable, intercept};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};
use tm_core::{BASE, LIMIT, envelope, id, resolve};
use tm_security::Policy;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
static RUNNING: Semaphore = Semaphore::const_new(8);
static BYTES: AtomicUsize = AtomicUsize::new(0);
struct Item {
    key: String,
    tool: String,
    started: Instant,
    background: bool,
    selector: Value,
    buf: Shared,
    cancel: CancellationToken,
    done: CancellationToken,
    result: Option<Value>,
    bytes: usize,
}
impl Drop for Item {
    fn drop(&mut self) {
        self.cancel.cancel();
        self.done.cancel();
        BYTES.fetch_sub(self.bytes, Ordering::SeqCst);
    }
}
impl Item {
    fn summary(&self) -> Value {
        let status = match &self.result {
            None => "running",
            Some(r) if r["cancelled"] == true => "cancelled",
            Some(r) if r["code"] == 0 && r["error_code"].is_null() => "completed",
            _ => "failed",
        };
        let ms = self
            .result
            .as_ref()
            .and_then(|v| v["duration_ms"].as_u64())
            .unwrap_or_else(|| self.started.elapsed().as_millis() as u64);
        json!({"status":status,"duration_ms":ms,"task_id":self.key})
    }
}
pub struct Jobs {
    items: Mutex<VecDeque<Item>>,
    local: Arc<Semaphore>,
    stop: CancellationToken,
}
impl Default for Jobs {
    fn default() -> Self {
        Self {
            items: Mutex::default(),
            local: Arc::new(Semaphore::new(4)),
            stop: CancellationToken::new(),
        }
    }
}
fn only(a: &Value, keys: &[&str]) -> Result<()> {
    ensure!(
        a.as_object()
            .unwrap()
            .keys()
            .all(|k| keys.contains(&k.as_str())),
        "INVALID_REQUEST"
    );
    Ok(())
}
impl Jobs {
    pub fn close(&self) {
        self.stop.cancel();
        self.items.lock().unwrap().clear()
    }
    fn retain(
        self: &Arc<Self>,
        items: &mut VecDeque<Item>,
        mut item: Item,
        mut result: Value,
    ) -> bool {
        if self.stop.is_cancelled() {
            return false;
        }
        let mut bytes = ["stdout", "stderr"]
            .iter()
            .filter_map(|k| result[*k].as_str())
            .map(str::len)
            .sum::<usize>()
            + result.get("report").map_or(0, |v| v.to_string().len());
        loop {
            if items.iter().filter(|i| i.result.is_some()).count() < 16
                && items.iter().map(|i| i.bytes).sum::<usize>() + bytes <= LIMIT
                && BYTES
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                        (n + bytes <= 4 * LIMIT).then_some(n + bytes)
                    })
                    .is_ok()
            {
                break;
            }
            if let Some(i) = items.iter().position(|i| i.result.is_some()) {
                items.remove(i);
            } else if item.background {
                result = json!({"stdout":"","stderr":"","error_code":"RESULT_LIMIT","code":null});
                bytes = 0;
            } else {
                return false;
            }
        }
        item.bytes = bytes;
        item.result = Some(result);
        item.done.cancel();
        let key = item.key.clone();
        let weak = Arc::downgrade(self);
        items.push_back(item);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(300)).await;
            if let Some(j) = weak.upgrade() {
                j.items.lock().unwrap().retain(|i| i.key != key);
            }
        });
        true
    }
    async fn task(&self, a: &Value, action: &str) -> Result<Value> {
        let id = a["task_id"].as_str().unwrap_or_default();
        match action {
            "list" => {
                only(a, &["action"])?;
                let list = self
                    .items
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|i| i.background)
                    .map(Item::summary)
                    .collect::<Vec<_>>();
                return Ok(envelope(
                    serde_json::to_string(&list)?,
                    false,
                    json!({"tasks":list}),
                ));
            }
            "cancel" => {
                only(a, &["action", "task_id"])?;
                let done = {
                    let items = self.items.lock().unwrap();
                    let item = items
                        .iter()
                        .find(|i| i.background && i.key == id)
                        .context("TASK_NOT_FOUND")?;
                    item.cancel.cancel();
                    item.done.clone()
                };
                done.cancelled().await
            }
            _ => only(a, &["action", "task_id", "incremental", "result_selector"])?,
        }
        let mut items = self.items.lock().unwrap();
        let i = items
            .iter_mut()
            .find(|i| i.background && i.key == id)
            .context("TASK_NOT_FOUND")?;
        let meta = i.summary();
        if action == "cancel" {
            return Ok(envelope(meta.to_string(), false, meta));
        }
        let selector = a.get("result_selector").unwrap_or(&i.selector).clone();
        let pattern = select::validate(&json!({"result_selector":selector}))?;
        let mut buf = i.buf.lock().unwrap();
        let mut v = i.result.clone().unwrap_or_else(|| buf.snapshot());
        if i.result.is_some() {
            v["result_id"] = json!(i.key)
        }
        v.as_object_mut()
            .unwrap()
            .extend(meta.as_object().unwrap().clone());
        if selector.is_null() && a["incremental"] != false {
            for (idx, k) in ["stdout", "stderr"].iter().enumerate() {
                let s = v[*k].as_str().unwrap_or("");
                let unread = s.get(buf.cursor[idx]..).unwrap_or("").to_owned();
                buf.cursor[idx] = s.len();
                v[*k] = json!(unread)
            }
        }
        drop(buf);
        drop(items);
        Ok(select::render(v, &selector, pattern.as_ref()))
    }
    pub async fn call(
        self: &Arc<Self>,
        root: Option<PathBuf>,
        p: Arc<Policy>,
        tool: &str,
        a: Value,
        actions: &Value,
    ) -> Result<Value> {
        let re = select::validate(&a)?;
        let selector = &a["result_selector"];
        if let Some(key) = a["result_id"].as_str() {
            only(&a, &["result_id", "result_selector"])?;
            let value = self
                .items
                .lock()
                .unwrap()
                .iter()
                .find(|i| i.key == key && i.tool == tool)
                .and_then(|i| i.result.clone())
                .context("RESULT_NOT_FOUND")?;
            return Ok(select::render(value, selector, re.as_ref()));
        }
        let bg = a["run_in_background"] == true;
        let mut grant = "";
        if tool == "shell" {
            let action = a["action"].as_str().unwrap_or("run");
            if action != "run" {
                return self.task(&a, action).await;
            }
            ensure!(
                a["task_id"].is_null()
                    && a["incremental"].is_null()
                    && (!bg || a["cache"] != false),
                "INVALID_REQUEST"
            );
            let s = a["command"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .context("INVALID_REQUEST")?;
            process::check(&p.execution.intercept, s)?;
        } else if tool == "git" {
            grant = git::grant(&a, actions, &p)?;
        }
        let local = self.local.clone().try_acquire_owned().context("BUSY")?;
        let global = RUNNING.try_acquire().context("BUSY")?;
        let base = if root.is_some() {
            PathBuf::from(BASE)
        } else {
            std::env::current_dir()?
        };
        let path = resolve(&base, a["cwd"].as_str().unwrap_or("."))?;
        let dir = if let Some(r) = &root {
            p.check(r, &path, grant != "read")?;
            ensure!(path.parent().is_some(), "MCP_ACCESS_DENIED");
            tm_security::directory(&path).map_err(|_| anyhow::anyhow!("MCP_ACCESS_DENIED"))?
        } else {
            std::fs::File::open(&path)?
        };
        let work = Work { path, dir };
        let started = Instant::now();
        let key = id();
        let buf = Shared::default();
        let stop = self.stop.child_token();
        let item = Item {
            key: key.clone(),
            tool: tool.into(),
            started,
            background: bg,
            selector: selector.clone(),
            buf: buf.clone(),
            cancel: stop.clone(),
            done: CancellationToken::new(),
            result: None,
            bytes: 0,
        };
        let timeout = Duration::from_secs(a["timeout"].as_u64().unwrap_or(120));
        let tool = tool.to_string();
        let grant = grant.to_string();
        let args = a.clone();
        let shared = buf.clone();
        let job = async move {
            let _permits = (local, global);
            let run = async {
                match tool.as_str() {
                    "git" => {
                        git::execute(
                            &work,
                            &args,
                            root.as_deref().unwrap_or(Path::new("/")),
                            &p,
                            &grant,
                        )
                        .await
                    }
                    "test" => runner::execute(&work, &args, &p.execution.intercept).await,
                    _ => {
                        let mut cmd =
                            work.command(&executable("sh").context("SHELL_NOT_FOUND")?)?;
                        cmd.args(["-c", args["command"].as_str().unwrap()]);
                        process::run(cmd, shared, None).await
                    }
                }
            };
            let mut result = tokio::select! {biased;_=stop.cancelled()=>json!({"code":null,"stdout":"","stderr":"","error_code":"CANCELLED","cancelled":true}),v=tokio::time::timeout(timeout,run)=>match v{Ok(r)=>r?,Err(_)=>json!({"code":null,"stdout":"","stderr":"","timedOut":true,"error_code":"TIMEOUT"})}};
            result["duration_ms"] = json!(started.elapsed().as_millis() as u64);
            Ok::<Value, anyhow::Error>(result)
        };
        if bg {
            let summary = item.summary();
            self.items.lock().unwrap().push_back(item);
            let jobs = self.clone();
            tokio::spawn(async move {
                let mut v = job.await.unwrap_or_else(
                    |_| json!({"code":null,"stdout":"","stderr":"","error_code":"COMMAND_FAILED"}),
                );
                v["result_id"] = json!(key);
                let mut items = jobs.items.lock().unwrap();
                let item = {
                    items
                        .iter()
                        .position(|i| i.key == key)
                        .and_then(|n| items.remove(n))
                };
                if let Some(item) = item {
                    item.buf.lock().unwrap().data = Default::default();
                    jobs.retain(&mut items, item, v);
                }
            });
            return Ok(envelope(summary.to_string(), false, summary));
        }
        let mut v = job.await?;
        if a["cache"] != false {
            buf.lock().unwrap().data = Default::default();
            v["result_id"] = json!(key);
            if !self.retain(&mut self.items.lock().unwrap(), item, v.clone()) {
                v.as_object_mut().unwrap().remove("result_id");
            }
        }
        Ok(select::render(v, selector, re.as_ref()))
    }
}
