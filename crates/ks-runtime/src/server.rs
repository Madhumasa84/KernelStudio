//! The session: handshake, frame loop, request dispatch, and shutdown.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use ks_protocol::{FrameError, Message, PROTOCOL_VERSION, Packet, codes, parse_header};
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Notify, Semaphore};

use crate::config::SessionConfig;
use crate::error::{RpcError, RpcResult};
use crate::fs::confine::Root;
use crate::outbox::Outbox;
use crate::{
    agents, code, data, experiments, fs, git, jobs, lsp, proc, resources, settings, templates,
    term, workspace,
};

pub const RUNTIME_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Requests processed concurrently. Further requests get `busy` at once;
/// notes (terminal input, acks) are never refused.
const MAX_IN_FLIGHT: usize = 64;

/// A successful reply: JSON result plus optional binary attachment.
pub struct Reply {
    pub value: Value,
    pub attachment: Vec<u8>,
}

impl From<Value> for Reply {
    fn from(value: Value) -> Self {
        Reply {
            value,
            attachment: Vec::new(),
        }
    }
}

impl Reply {
    pub fn with(value: Value, attachment: Vec<u8>) -> Self {
        Reply { value, attachment }
    }
}

/// Shared state of one session.
pub struct Ctx {
    pub cfg: SessionConfig,
    pub roots: Vec<Root>,
    pub out: Outbox,
    pub procs: proc::Supervisor,
    pub terms: term::Terminals,
    pub fs: fs::FsState,
    pub res: resources::Resources,
    pub jobs: jobs::Jobs,
    pub agents: agents::AgentState,
    pub lsp: Arc<lsp::Servers>,
    pub started: Instant,
    shutdown: Notify,
    stopping: AtomicBool,
}

impl Ctx {
    pub fn root(&self, id: &str) -> RpcResult<&Root> {
        self.roots
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(|| RpcError::not_found(format!("unknown workspace root {id:?}")))
    }

    /// The first writable root: where templates, exports and agents default to.
    pub fn primary(&self) -> Option<&Root> {
        self.roots.iter().find(|r| r.writable)
    }

    /// Refuse a call whose feature the provider disabled, with its reason.
    pub fn require(&self, feature: &str) -> RpcResult<()> {
        match self.cfg.features.get(feature) {
            Some(g) if !g.enabled => Err(RpcError::new(
                codes::FEATURE_DISABLED,
                g.reason
                    .clone()
                    .unwrap_or_else(|| format!("{feature} is not available in this environment")),
            )
            .details(json!({ "feature": feature }))),
            _ => Ok(()),
        }
    }

    pub fn python(&self) -> std::path::PathBuf {
        self.cfg.python.clone().unwrap_or_else(|| "python3".into())
    }

    pub fn is_stopping(&self) -> bool {
        self.stopping.load(Ordering::SeqCst)
    }

    pub fn request_shutdown(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.shutdown.notify_one();
    }
}

/// Deserialize request params, mapping errors to `bad_request`.
pub fn params<T: DeserializeOwned>(p: Value) -> RpcResult<T> {
    let p = if p.is_null() { json!({}) } else { p };
    serde_json::from_value(p).map_err(|e| RpcError::bad_request(format!("invalid parameters: {e}")))
}

/// Common `{root, path}` reference used by most file-oriented methods.
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PathRef {
    pub root: String,
    #[serde(default)]
    pub path: String,
}

enum ReadErr {
    Eof,
    Fatal(String),
    Message(String, Option<String>),
}

async fn read_packet<R: AsyncRead + Unpin>(r: &mut R) -> Result<Packet, ReadErr> {
    let mut hdr = [0u8; 4];
    if let Err(e) = r.read_exact(&mut hdr).await {
        return Err(if e.kind() == std::io::ErrorKind::UnexpectedEof {
            ReadErr::Eof
        } else {
            ReadErr::Fatal(e.to_string())
        });
    }
    let total = parse_header(hdr).map_err(|e| ReadErr::Fatal(e.to_string()))?;
    let mut body = vec![0u8; total];
    r.read_exact(&mut body)
        .await
        .map_err(|e| ReadErr::Fatal(format!("truncated frame: {e}")))?;
    // Keep a copy of the JSON prefix so a malformed request can still be
    // answered by id.
    let id_hint = body.get(4..).and_then(|rest| {
        let json_len = u32::from_be_bytes([body[0], body[1], body[2], body[3]]) as usize;
        let v: Value = serde_json::from_slice(rest.get(..json_len)?).ok()?;
        v.get("id")?.as_str().map(str::to_string)
    });
    match Packet::from_body(body) {
        Ok(p) => Ok(p),
        Err(FrameError::Message(m)) => Err(ReadErr::Message(m, id_hint)),
        Err(e) => Err(ReadErr::Fatal(e.to_string())),
    }
}

async fn writer<W: AsyncWrite + Unpin>(mut w: W, mut rx: tokio::sync::mpsc::Receiver<Packet>) {
    while let Some(p) = rx.recv().await {
        let bytes = match p.encode() {
            Ok(b) => b,
            Err(e) => {
                // An attachment too large to frame: report instead of dying.
                let fallback = match &p.msg {
                    Message::Res { id, .. } => Message::err(
                        id.clone(),
                        RpcError::new(codes::TOO_LARGE, format!("response too large: {e}"))
                            .into_body(),
                    ),
                    _ => Message::event("protocol.error", json!({ "message": e.to_string() })),
                };
                match Packet::new(fallback).encode() {
                    Ok(b) => b,
                    Err(_) => continue,
                }
            }
        };
        if w.write_all(&bytes).await.is_err() {
            return;
        }
        if rx.is_empty() && w.flush().await.is_err() {
            return;
        }
    }
    let _ = w.flush().await;
}

/// Run one session over the given byte streams. Returns the process exit code.
pub async fn serve<R, W>(mut input: R, output: W) -> i32
where
    R: AsyncRead + Unpin + Send + 'static,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out, rx) = Outbox::new();
    let writer_task = tokio::spawn(writer(output, rx));

    let hello = match tokio::time::timeout(Duration::from_secs(30), read_packet(&mut input)).await {
        Ok(Ok(p)) => p,
        _ => {
            log("no valid hello frame received; exiting");
            out.event("protocol.error", json!({"message": "expected hello"}))
                .await;
            drop(out);
            let _ = writer_task.await;
            return 2;
        }
    };
    let (cfg, client) = match hello.msg {
        Message::Hello {
            protocol,
            client,
            config,
        } if protocol == PROTOCOL_VERSION => match SessionConfig::parse(config) {
            Ok(cfg) => (cfg, client),
            Err(e) => return fail(out, writer_task, &e).await,
        },
        Message::Hello { protocol, .. } => {
            let msg = format!(
                "protocol mismatch: client speaks v{protocol}, runtime speaks v{PROTOCOL_VERSION}. Reinstall kernelstudio so the Python package and runtime match."
            );
            return fail(out, writer_task, &msg).await;
        }
        _ => return fail(out, writer_task, "first frame must be hello").await,
    };

    let ctx = match build_ctx(cfg, out.clone()) {
        Ok(c) => Arc::new(c),
        Err(e) => return fail(out, writer_task, &e).await,
    };
    log(&format!("session started for {client}"));

    let roots: Vec<Value> = ctx
        .roots
        .iter()
        .map(|r| json!({"id": r.id, "label": r.label, "path": r.path, "writable": r.writable}))
        .collect();
    let welcome = Message::Welcome {
        protocol: PROTOCOL_VERSION,
        runtime: RUNTIME_VERSION.into(),
        pid: std::process::id(),
        info: json!({
            "roots": roots,
            "missing_roots": missing_roots(&ctx),
            "features": ctx.cfg.features,
            "data_dir": ctx.cfg.data_dir,
            "platform": {"os": std::env::consts::OS, "arch": std::env::consts::ARCH},
        }),
    };
    out.send(Packet::new(welcome)).await;

    background::start(&ctx);

    // Frames are read by a dedicated task: reading is not cancel-safe, so it
    // must never sit inside a select! that can drop a half-read frame.
    let (frames_tx, mut frames) = tokio::sync::mpsc::channel::<Result<Packet, ReadErr>>(16);
    tokio::spawn(async move {
        loop {
            let r = read_packet(&mut input).await;
            let stop = matches!(r, Err(ReadErr::Eof | ReadErr::Fatal(_)));
            if frames_tx.send(r).await.is_err() || stop {
                break;
            }
        }
    });
    use tokio::signal::unix::{SignalKind, signal};
    let mut sig_term = signal(SignalKind::terminate()).ok();
    let mut sig_hup = signal(SignalKind::hangup()).ok();
    // Kernel interrupts may reach us if we share its process group; they are
    // meant for the user's code, not the IDE, so they are ignored.
    let mut sig_int = signal(SignalKind::interrupt()).ok();

    let limiter = Arc::new(Semaphore::new(MAX_IN_FLIGHT));
    let code = loop {
        let next = tokio::select! {
            f = frames.recv() => f.unwrap_or(Err(ReadErr::Eof)),
            _ = ctx.shutdown.notified() => break 0,
            _ = recv_sig(&mut sig_term) => { log("SIGTERM received"); break 0 }
            _ = recv_sig(&mut sig_hup) => { log("SIGHUP received"); break 0 }
            _ = recv_sig(&mut sig_int) => continue,
        };
        match next {
            Ok(Packet {
                msg: Message::Req { id, m, p },
                attachment,
            }) => {
                let Ok(permit) = limiter.clone().try_acquire_owned() else {
                    let e = RpcError::new(codes::BUSY, "too many requests in flight")
                        .hint("Retry shortly.");
                    out.send(Packet::new(Message::err(id, e.into_body()))).await;
                    continue;
                };
                let ctx = ctx.clone();
                tokio::spawn(async move {
                    let reply = dispatch(&ctx, &m, p, attachment).await;
                    let pkt = match reply {
                        Ok(r) => Packet::with_attachment(Message::ok(id, r.value), r.attachment),
                        Err(e) => Packet::new(Message::err(id, e.into_body())),
                    };
                    ctx.out.send(pkt).await;
                    drop(permit);
                });
            }
            Ok(Packet {
                msg: Message::Note { m, p },
                attachment,
            }) => note(&ctx, &m, p, attachment).await,
            Ok(_) => {
                out.event(
                    "protocol.error",
                    json!({"message": "unexpected message type from client"}),
                )
                .await;
            }
            Err(ReadErr::Message(m, Some(id))) => {
                let e = RpcError::new(codes::PROTOCOL, format!("malformed request: {m}"));
                out.send(Packet::new(Message::err(id, e.into_body()))).await;
            }
            Err(ReadErr::Message(m, None)) => {
                out.event(
                    "protocol.error",
                    json!({"message": format!("malformed message: {m}")}),
                )
                .await;
            }
            Err(ReadErr::Eof) => break 0,
            Err(ReadErr::Fatal(m)) => {
                log(&format!("fatal protocol error: {m}"));
                out.event("protocol.error", json!({"message": m, "fatal": true}))
                    .await;
                break 3;
            }
        }
    };

    ctx.stopping.store(true, Ordering::SeqCst);
    shutdown(&ctx).await;
    drop(ctx);
    drop(out);
    let _ = tokio::time::timeout(Duration::from_secs(2), writer_task).await;
    code
}

async fn fail(out: Outbox, writer_task: tokio::task::JoinHandle<()>, msg: &str) -> i32 {
    log(msg);
    out.event("protocol.error", json!({"message": msg, "fatal": true}))
        .await;
    drop(out);
    let _ = writer_task.await;
    2
}

async fn recv_sig(s: &mut Option<tokio::signal::unix::Signal>) {
    match s {
        Some(s) => {
            s.recv().await;
        }
        None => std::future::pending::<()>().await,
    }
}

fn missing_roots(ctx: &Ctx) -> Vec<Value> {
    ctx.cfg
        .roots
        .iter()
        .filter(|c| !ctx.roots.iter().any(|r| r.id == c.id))
        .map(|c| json!({"id": c.id, "path": c.path}))
        .collect()
}

fn build_ctx(cfg: SessionConfig, out: Outbox) -> Result<Ctx, String> {
    std::fs::create_dir_all(&cfg.data_dir)
        .map_err(|e| format!("cannot create data dir {:?}: {e}", cfg.data_dir))?;
    let mut roots = Vec::new();
    for rc in &cfg.roots {
        match Root::open(rc) {
            Ok(r) => roots.push(r),
            Err(e) => log(&format!("skipping root {} ({:?}): {e}", rc.id, rc.path)),
        }
    }
    if roots.is_empty() {
        return Err("none of the configured workspace roots exist".into());
    }
    let procs = proc::Supervisor::new();
    let lsp = Arc::new(lsp::Servers::new());
    Ok(Ctx {
        terms: term::Terminals::new(),
        fs: fs::FsState::new(out.clone(), lsp.clone()),
        res: resources::Resources::new(),
        jobs: jobs::Jobs::new(),
        agents: agents::AgentState::default(),
        lsp,
        procs,
        roots,
        out,
        cfg,
        started: Instant::now(),
        shutdown: Notify::new(),
        stopping: AtomicBool::new(false),
    })
}

async fn dispatch(ctx: &Arc<Ctx>, m: &str, p: Value, att: Vec<u8>) -> RpcResult<Reply> {
    let (ns, _) = m.split_once('.').unwrap_or((m, ""));
    match ns {
        "session" => session(ctx, m, p).await,
        "fs" => fs::rpc(ctx, m, p, att).await,
        "term" => term::rpc(ctx, m, p, att).await,
        "proc" => proc::rpc(ctx, m, p).await,
        "res" => resources::rpc(ctx, m, p).await,
        "git" => git::rpc(ctx, m, p).await,
        "agents" => agents::rpc(ctx, m, p).await,
        "adapter" | "jobs" => jobs::rpc(ctx, m, p).await,
        "code" => code::rpc(ctx, m, p, att).await,
        "lsp" => lsp::rpc(ctx, m, p).await,
        "data" => data::rpc(ctx, m, p).await,
        "exp" => experiments::rpc(ctx, m, p).await,
        "workspace" => workspace::rpc(ctx, m, p).await,
        "settings" => settings::rpc(ctx, m, p).await,
        "templates" => templates::rpc(ctx, m, p).await,
        _ => Err(unknown(m)),
    }
}

pub fn unknown(m: &str) -> RpcError {
    RpcError::new(codes::UNKNOWN_METHOD, format!("unknown method {m:?}"))
}

async fn note(ctx: &Arc<Ctx>, m: &str, p: Value, att: Vec<u8>) {
    let r = match m {
        "term.input" | "term.ack" => term::note(ctx, m, p, att),
        "lsp.open" | "lsp.change" | "lsp.close" => lsp::note(ctx, m, p),
        _ => Err(unknown(m)),
    };
    if let Err(e) = r {
        // Notes have no response channel; surface the problem as an event.
        ctx.out.try_event(
            "note.error",
            json!({"method": m, "code": e.code, "message": e.message}),
        );
    }
}

async fn session(ctx: &Arc<Ctx>, m: &str, _p: Value) -> RpcResult<Reply> {
    match m {
        "session.info" => Ok(json!({
            "runtime": RUNTIME_VERSION,
            "protocol": PROTOCOL_VERSION,
            "pid": std::process::id(),
            "uptime_s": ctx.started.elapsed().as_secs_f64(),
            "provider": ctx.cfg.provider,
            "features": ctx.cfg.features,
        })
        .into()),
        "session.shutdown" => {
            ctx.request_shutdown();
            Ok(json!({"stopping": true}).into())
        }
        "session.ping" => Ok(json!({"pong": true}).into()),
        _ => Err(unknown(m)),
    }
}

/// Stop everything this session started, then reap orphans.
async fn shutdown(ctx: &Arc<Ctx>) {
    log("shutting down: stopping managed processes");
    ctx.fs.stop();
    ctx.lsp.stop_all().await;
    let ctx2 = ctx.clone();
    let _ = tokio::task::spawn_blocking(move || {
        ctx2.procs.shutdown_all(Duration::from_millis(1500));
    })
    .await;
    log("shutdown complete");
}

pub fn log(msg: &str) {
    eprintln!("[kernelstudio-runtime] {msg}");
}

mod background {
    use super::*;

    /// Periodic housekeeping: orphan reaping, stale upload cleanup, and
    /// language servers nobody uses.
    pub fn start(ctx: &Arc<Ctx>) {
        let weak = Arc::downgrade(ctx);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(5));
            loop {
                tick.tick().await;
                let Some(ctx) = weak.upgrade() else { break };
                if ctx.is_stopping() {
                    break;
                }
                ctx.lsp.stop_unused();
                let c = ctx.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    c.procs.reap_orphans();
                    c.fs.expire_uploads(Duration::from_secs(600));
                })
                .await;
            }
        });
    }
}

#[cfg(test)]
mod future_size_tests {
    use super::*;

    fn size<Fut>(_: impl FnOnce() -> Fut) -> usize {
        std::mem::size_of::<Fut>()
    }

    /// Request futures live on tokio worker stacks and are moved through
    /// several frames when polled; keep them small so debug builds cannot
    /// overflow the stack (a 16 KiB array in a subprocess helper once did).
    #[test]
    #[allow(unreachable_code)]
    fn request_futures_stay_small() {
        let s = size(|| dispatch(unreachable!(), "", Value::Null, vec![]));
        assert!(s < 8 * 1024, "dispatch future is {s} bytes");
    }
}
