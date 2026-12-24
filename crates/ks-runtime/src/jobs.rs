//! Python adapter queries and long-running jobs.
//!
//! Mature ML-ecosystem libraries (huggingface_hub, kagglehub, pyarrow,
//! datasets) are used from Python adapter scripts shipped in the
//! `kernelstudio.adapters` package. Rust owns everything around them:
//! the allowlist of operations, process lifecycle and supervision,
//! progress events, cancellation, timeouts and storage checks.
//!
//! Adapter protocol: arguments arrive as one JSON object on stdin; the
//! adapter writes JSON lines to stdout — `{"type":"progress",...}` while
//! working and one final `{"type":"result","data":...}` or
//! `{"type":"error","code":...,"message":...}`.

use std::collections::{BTreeMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ks_protocol::codes;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

use crate::error::{RpcError, RpcResult};
use crate::proc::{Action, now_ms};
use crate::server::{Ctx, Reply, params, unknown};
use crate::util;

/// Operations that return quickly.
const QUERIES: &[(&str, &str)] = &[
    ("hub", "search"),
    ("hub", "info"),
    ("hub", "cache"),
    ("hub", "token_status"),
    ("hub", "dataset_search"),
    ("hub", "dataset_info"),
    ("kaggle", "status"),
    ("kaggle", "model_search"),
    ("kaggle", "dataset_search"),
    ("data", "parquet_preview"),
    ("data", "hf_preview"),
];
/// Queries that delete data.
const CONFIRM_QUERIES: &[(&str, &str)] = &[("hub", "remove")];
/// Operations run as background jobs with progress.
const JOBS: &[(&str, &str)] = &[
    ("hub", "download"),
    ("hub", "dataset_download"),
    ("kaggle", "model_download"),
    ("kaggle", "dataset_download"),
];

const QUERY_TIMEOUT: Duration = Duration::from_secs(120);
const LOG_LINES: usize = 200;

#[derive(Clone)]
struct Job {
    id: u32,
    adapter: String,
    op: String,
    args: Value,
    proc_id: u32,
    state: &'static str,
    progress: Value,
    result: Option<Value>,
    error: Option<Value>,
    log: VecDeque<String>,
    started_ms: i64,
    ended_ms: Option<i64>,
}

impl Job {
    fn json(&self) -> Value {
        json!({
            "id": self.id, "adapter": self.adapter, "op": self.op, "args": self.args, "proc_id": self.proc_id,
            "state": self.state, "progress": self.progress, "result": self.result, "error": self.error,
            "started_ms": self.started_ms, "ended_ms": self.ended_ms,
        })
    }
}

#[derive(Default)]
pub struct Jobs {
    map: Mutex<BTreeMap<u32, Job>>,
    next: AtomicU32,
}

impl Jobs {
    pub fn new() -> Self {
        Self::default()
    }
}

/// Empty private working directory for adapters, so a planted module in the
/// user's workspace can never shadow a library import.
fn adapter_cwd(ctx: &Ctx) -> RpcResult<PathBuf> {
    let d = ctx.cfg.data_dir.join("adapter-cwd");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

fn adapter_cmd(ctx: &Ctx, adapter: &str, op: &str) -> RpcResult<tokio::process::Command> {
    let mut c = util::command(ctx.python());
    c.args(["-m", "kernelstudio.adapters", adapter, op])
        .current_dir(adapter_cwd(ctx)?)
        .env("PYTHONSAFEPATH", "1")
        .env("PYTHONUNBUFFERED", "1")
        .env("KERNELSTUDIO_DATA_DIR", &ctx.cfg.data_dir)
        .env("HF_HUB_DISABLE_TELEMETRY", "1");
    Ok(c)
}

fn adapter_error(v: &Value) -> RpcError {
    let code = match v["code"].as_str().unwrap_or("") {
        "not_found" => codes::NOT_FOUND,
        "auth_required" | "gated" => codes::PERMISSION_DENIED,
        "unsupported" | "missing_dependency" => codes::UNSUPPORTED,
        "bad_request" => codes::BAD_REQUEST,
        _ => codes::COMMAND_FAILED,
    };
    let mut e = RpcError::new(
        code,
        v["message"]
            .as_str()
            .unwrap_or("adapter failed")
            .to_string(),
    );
    if let Some(h) = v["hint"].as_str() {
        e = e.hint(h);
    }
    e.details(json!({"adapter_code": v["code"]}))
}

/// Resolve any `{"root","path"}` objects in adapter args to absolute paths
/// confined to the workspace (`*_path` keys only).
fn resolve_paths(ctx: &Ctx, args: &mut Value) -> RpcResult<()> {
    let Some(obj) = args.as_object_mut() else {
        return Ok(());
    };
    for (k, v) in obj.iter_mut() {
        if !k.ends_with("_path") || !v.is_object() {
            continue;
        }
        let r: crate::server::PathRef = serde_json::from_value(v.clone())?;
        let root = ctx.root(&r.root)?;
        let res = crate::fs::confine::resolve(root, &r.path, true, rustix::fs::OFlags::PATH)?;
        if k.starts_with("dest") || k.starts_with("local_dir") {
            root.check_writable()?;
        }
        *v = json!(root.abs(&res.rel));
    }
    Ok(())
}

pub async fn query(ctx: &Arc<Ctx>, adapter: &str, op: &str, mut args: Value) -> RpcResult<Value> {
    resolve_paths(ctx, &mut args)?;
    let cmd = adapter_cmd(ctx, adapter, op)?;
    let c = util::run(
        cmd,
        QUERY_TIMEOUT,
        16 * 1024 * 1024,
        Some(serde_json::to_vec(&args)?),
    )
    .await?;
    let out = c.stdout_str();
    let last = out.lines().rev().find_map(|l| {
        serde_json::from_str::<Value>(l)
            .ok()
            .filter(|v| v.get("type").is_some())
    });
    match last {
        Some(v) if v["type"] == "result" => Ok(v["data"].clone()),
        Some(v) if v["type"] == "error" => Err(adapter_error(&v)),
        _ => {
            let err = c.stderr_str();
            let tail: String = err
                .lines()
                .rev()
                .take(5)
                .collect::<Vec<_>>()
                .into_iter()
                .rev()
                .collect::<Vec<_>>()
                .join("\n");
            Err(RpcError::new(codes::COMMAND_FAILED, format!("adapter {adapter}.{op} failed: {tail}"))
                .hint("Check that the kernelstudio Python package is importable by the configured interpreter."))
        }
    }
}

/// Free bytes on the filesystem holding `p` (or its nearest existing parent).
pub fn free_space(p: &Path) -> Option<u64> {
    let mut cur = Some(p);
    while let Some(c) = cur {
        if let Ok(v) = rustix::fs::statvfs(c) {
            return Some(v.f_bavail * v.f_frsize);
        }
        cur = c.parent();
    }
    None
}

fn hf_cache_dir() -> PathBuf {
    if let Some(h) = std::env::var_os("HF_HUB_CACHE") {
        return h.into();
    }
    if let Some(h) = std::env::var_os("HF_HOME") {
        return PathBuf::from(h).join("hub");
    }
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| "/root".into())
        .join(".cache/huggingface/hub")
}

async fn start_job(
    ctx: &Arc<Ctx>,
    adapter: String,
    op: String,
    mut args: Value,
) -> RpcResult<Value> {
    resolve_paths(ctx, &mut args)?;
    // Storage accounting: refuse downloads that cannot fit.
    if let Some(need) = args["estimated_bytes"].as_u64() {
        let target = args["local_dir_path"]
            .as_str()
            .map(PathBuf::from)
            .unwrap_or_else(hf_cache_dir);
        if let Some(free) = free_space(&target)
            && need.saturating_add(256 << 20) > free
        {
            return Err(RpcError::new(
                codes::TOO_LARGE,
                format!("needs ~{need} bytes but only {free} are free"),
            )
            .hint("Free disk space or choose fewer files.")
            .details(json!({"needed": need, "free": free})));
        }
    }
    let mut cmd = adapter_cmd(ctx, &adapter, &op)?;
    cmd.stdin(Stdio::piped());
    util::new_session(&mut cmd);
    let (mut child, owned) = util::spawn_owned(|| cmd.spawn(), |c| c.id())
        .map_err(|e| RpcError::new(codes::COMMAND_FAILED, format!("cannot start adapter: {e}")))?;
    let pid = child.id().map(|p| p as i32).unwrap_or(-1);
    let id = ctx.jobs.next.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("{adapter}.{op}");
    let proc_id = ctx.procs.register(
        pid,
        "job",
        &label,
        vec![
            ctx.python().to_string_lossy().into_owned(),
            "-m".into(),
            "kernelstudio.adapters".into(),
            adapter.clone(),
            op.clone(),
        ],
        &adapter_cwd(ctx)?.to_string_lossy(),
        json!({"job": id}),
    );
    let job = Job {
        id,
        adapter: adapter.clone(),
        op: op.clone(),
        args: args.clone(),
        proc_id,
        state: "running",
        progress: json!({}),
        result: None,
        error: None,
        log: VecDeque::new(),
        started_ms: now_ms(),
        ended_ms: None,
    };
    let info = job.json();
    ctx.jobs.map.lock().unwrap().insert(id, job);

    let mut stdin = child.stdin.take().expect("piped");
    let payload = serde_json::to_vec(&args)?;
    tokio::spawn(async move {
        let _ = stdin.write_all(&payload).await;
    });
    let stdout = child.stdout.take().expect("piped");
    let stderr = child.stderr.take().expect("piped");
    let c2 = ctx.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        while let Ok(Some(l)) = lines.next_line().await {
            if let Some(j) = c2.jobs.map.lock().unwrap().get_mut(&id) {
                j.log.push_back(l.chars().take(500).collect());
                while j.log.len() > LOG_LINES {
                    j.log.pop_front();
                }
            }
        }
    });
    let ctx = ctx.clone();
    tokio::spawn(async move {
        let mut lines = BufReader::new(stdout).lines();
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        while let Ok(Some(l)) = lines.next_line().await {
            let Ok(v) = serde_json::from_str::<Value>(&l) else {
                continue;
            };
            let mut emit = None;
            {
                let mut m = ctx.jobs.map.lock().unwrap();
                let Some(j) = m.get_mut(&id) else { continue };
                match v["type"].as_str() {
                    Some("progress") => {
                        j.progress = v.clone();
                        if last_emit.elapsed() >= Duration::from_millis(250) {
                            last_emit = Instant::now();
                            emit = Some(json!({"id": id, "progress": v}));
                        }
                    }
                    Some("result") => j.result = Some(v["data"].clone()),
                    Some("error") => j.error = Some(v.clone()),
                    _ => {}
                }
            }
            if let Some(e) = emit {
                ctx.out.event("job.progress", e).await;
            }
        }
        let status = child.wait().await.ok();
        drop(owned);
        let code = status.and_then(|s| s.code());
        // Described as terminals describe it (strsignal, through portable_pty).
        let signal = status.and_then(|s| {
            portable_pty::ExitStatus::from(s)
                .signal()
                .map(str::to_string)
        });
        ctx.procs.mark_exited(proc_id, code, signal);
        let snapshot = {
            let mut m = ctx.jobs.map.lock().unwrap();
            let Some(j) = m.get_mut(&id) else { return };
            if j.state == "running" {
                j.state = if j.result.is_some() && code == Some(0) {
                    "done"
                } else {
                    "failed"
                };
                if j.state == "failed" && j.error.is_none() {
                    let tail: Vec<String> = j.log.iter().rev().take(5).rev().cloned().collect();
                    j.error = Some(
                        json!({"message": format!("adapter exited with {code:?}"), "stderr": tail}),
                    );
                }
            }
            j.ended_ms = Some(now_ms());
            j.json()
        };
        ctx.out.event("job.finished", snapshot).await;
    });
    Ok(info)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpParams {
    adapter: String,
    op: String,
    #[serde(default)]
    args: Value,
    #[serde(default)]
    confirm: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct JobId {
    id: u32,
}

fn allowed(list: &[(&str, &str)], a: &str, o: &str) -> bool {
    list.iter().any(|(x, y)| *x == a && *y == o)
}

fn feature_for(adapter: &str, op: &str) -> &'static str {
    match (adapter, op) {
        ("data", _) | (_, "dataset_search" | "dataset_info" | "dataset_download") => "datasets",
        _ => "models",
    }
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "adapter.query" => {
            let p: OpParams = params(p)?;
            let destructive = allowed(CONFIRM_QUERIES, &p.adapter, &p.op);
            if !allowed(QUERIES, &p.adapter, &p.op) && !destructive {
                return Err(RpcError::bad_request(format!(
                    "adapter operation {}.{} is not allowed",
                    p.adapter, p.op
                )));
            }
            ctx.require(feature_for(&p.adapter, &p.op))?;
            if destructive && !p.confirm {
                return Err(RpcError::confirm(&format!("{}.{}", p.adapter, p.op)));
            }
            Ok(query(
                ctx,
                &p.adapter,
                &p.op,
                if p.args.is_null() { json!({}) } else { p.args },
            )
            .await?
            .into())
        }
        "jobs.start" => {
            let p: OpParams = params(p)?;
            if !allowed(JOBS, &p.adapter, &p.op) {
                return Err(RpcError::bad_request(format!(
                    "job {}.{} is not allowed",
                    p.adapter, p.op
                )));
            }
            ctx.require(feature_for(&p.adapter, &p.op))?;
            if !p.confirm {
                return Err(RpcError::confirm("starting a download"));
            }
            Ok(start_job(
                ctx,
                p.adapter,
                p.op,
                if p.args.is_null() { json!({}) } else { p.args },
            )
            .await?
            .into())
        }
        "jobs.list" => {
            let list: Vec<Value> = ctx
                .jobs
                .map
                .lock()
                .unwrap()
                .values()
                .map(Job::json)
                .collect();
            Ok(json!({"jobs": list}).into())
        }
        "jobs.cancel" => {
            let p: JobId = params(p)?;
            let proc_id = {
                let mut m = ctx.jobs.map.lock().unwrap();
                let j = m
                    .get_mut(&p.id)
                    .ok_or_else(|| RpcError::not_found("unknown job"))?;
                if j.state != "running" {
                    return Ok(j.json().into());
                }
                j.state = "cancelled";
                j.proc_id
            };
            let _ = ctx.procs.signal(proc_id, Action::Terminate);
            let procs = ctx.procs.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(5)).await;
                let _ = procs.signal(proc_id, Action::Kill);
            });
            Ok(json!({"id": p.id, "state": "cancelled"}).into())
        }
        "jobs.log" => {
            let p: JobId = params(p)?;
            let m = ctx.jobs.map.lock().unwrap();
            let j = m
                .get(&p.id)
                .ok_or_else(|| RpcError::not_found("unknown job"))?;
            Ok(json!({"id": p.id, "log": j.log}).into())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allowlists_are_disjoint_and_checked() {
        assert!(allowed(QUERIES, "hub", "search"));
        assert!(!allowed(QUERIES, "hub", "download"));
        assert!(!allowed(QUERIES, "os", "system"));
        for (a, o) in JOBS {
            assert!(!allowed(QUERIES, a, o));
        }
        assert_eq!(feature_for("hub", "dataset_download"), "datasets");
        assert_eq!(feature_for("hub", "download"), "models");
    }

    #[test]
    fn adapter_errors_map_to_codes() {
        let e = adapter_error(
            &json!({"type": "error", "code": "gated", "message": "accept the license", "hint": "visit the page"}),
        );
        assert_eq!(e.code, codes::PERMISSION_DENIED);
        assert_eq!(e.hint.as_deref(), Some("visit the page"));
    }
}
