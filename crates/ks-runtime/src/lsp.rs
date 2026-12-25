//! Python language servers: completion, problems, hover, go to definition.
//!
//! The server is one the user installed. It is started when the editor first
//! needs it, one for each workspace root, and speaks the Language Server
//! Protocol over its standard input and output only. The client does not
//! speak that protocol to it: it names files as `(root, path)`, and every
//! message is built here, so a server never hears of a file that workspace
//! confinement refused, and the client never gets a location it could open
//! around it.
//!
//! A server reads a project as soon as one of its files is open, so none may
//! run the project's code. All of them start in `/`: a Python program started
//! in the project's folder imports the `json.py` it finds there. They are
//! told which interpreter to use, or basedpyright runs the `.venv/bin/python`
//! of the folder. The parts of pylsp that load plugins or modules a project
//! names are off. rust-analyzer runs build scripts and is not offered.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use ks_protocol::codes;
use rustix::fs::OFlags;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

use crate::code;
use crate::error::{RpcError, RpcResult};
use crate::fs::confine::{Root, components, resolve};
use crate::outbox::Outbox;
use crate::proc::{Action, Supervisor};
use crate::server::{Ctx, Reply, log, params, unknown};
use crate::util;

/// Largest message taken from a server. A larger one is read past and dropped.
const MAX_MESSAGE: usize = 8 * 1024 * 1024;
const MAX_HEADER: u64 = 4096;
/// Messages and bytes waiting for a server to read them. One that is this far
/// behind has stopped reading, and is stopped.
const MAX_QUEUED: usize = 256;
const MAX_QUEUED_BYTES: usize = 16 * 1024 * 1024;
const MAX_DOCS: usize = 200;
/// What one answer or event may carry to the client.
const MAX_ITEMS: usize = 500;
const MAX_PROBLEMS: usize = 1000;
const MAX_LIST_BYTES: usize = 1024 * 1024;
const MAX_TEXT: usize = 64 * 1024;
const MAX_TARGETS: usize = 20;
const START_TIMEOUT: Duration = Duration::from_secs(60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// How long a server that was told to stop has before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(3);
const IDLE: Duration = Duration::from_secs(600);

const HINT: &str = "Install a Python language server in the notebook's environment (pip install basedpyright) for completion, type errors, hover and go to definition.";

/// The supported servers, in order of preference. The `pyright` package of
/// PyPI is not one of them: it downloads Node.js and pyright itself when it
/// is first started.
const SERVERS: [(&str, &str, &[&str]); 3] = [
    ("basedpyright", "basedpyright-langserver", &["--stdio"]),
    ("pylsp", "pylsp", &[]),
    ("jedi-language-server", "jedi-language-server", &[]),
];

/// `(initializationOptions, settings)` for a server. `python` is the
/// notebook's interpreter.
fn options(name: &str, python: Option<&Path>) -> (Value, Value) {
    match name {
        "basedpyright" => (
            Value::Null,
            json!({
                "python": {"pythonPath": python},
                "basedpyright": {"analysis": {
                    // The defaults of a folder without a configuration of its own.
                    "typeCheckingMode": "standard",
                    "diagnosticMode": "openFilesOnly",
                    // Reads every file of the workspace: 2 GB with 4000 files.
                    "autoImportCompletions": false,
                }},
            }),
        ),
        "pylsp" => {
            let off = json!({"enabled": false});
            let plugins = json!({
                "pylsp_mypy": off, "pylint": off, "flake8": off, "rope_autoimport": off, "rope_completion": off,
                "jedi": {"environment": python},
            });
            (json!({"pylsp": {"plugins": plugins}}), Value::Null)
        }
        _ => (
            json!({"workspace": {"environmentPath": python}}),
            Value::Null,
        ),
    }
}

// ---------------------------------------------------------------- messages

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Position {
    line: u32,
    character: u32,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Range {
    start: Position,
    end: Position,
}

/// Part of a document that was replaced, or all of it without a range.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Change {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    range: Option<Range>,
    text: String,
}

/// One message from a server, or the size of one over the limit.
enum Frame {
    Body(Vec<u8>),
    Oversize(usize),
}

/// Read one `Content-Length` frame; `None` at the end of the stream.
async fn read_frame<R: AsyncBufRead + Unpin>(r: &mut R) -> Result<Option<Frame>, String> {
    let mut len: Option<usize> = None;
    let mut line = Vec::new();
    loop {
        line.clear();
        (&mut *r)
            .take(MAX_HEADER)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|e| e.to_string())?;
        if line.is_empty() {
            return Ok(None);
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim();
        if text.is_empty() {
            break;
        }
        match text.split_once(':') {
            Some((k, v)) if k.eq_ignore_ascii_case("content-length") => len = v.trim().parse().ok(),
            Some(_) => {}
            None => return Err("it printed something that is not a message".into()),
        }
    }
    let len = len.ok_or("it sent a message without a length")?;
    if len > MAX_MESSAGE {
        let mut rest = (&mut *r).take(len as u64);
        tokio::io::copy(&mut rest, &mut tokio::io::sink())
            .await
            .map_err(|e| e.to_string())?;
        return Ok(Some(Frame::Oversize(len)));
    }
    let mut body = vec![0; len];
    match r.read_exact(&mut body).await {
        Ok(_) => Ok(Some(Frame::Body(body))),
        Err(_) => Ok(None),
    }
}

fn uri_of(path: &Path) -> String {
    let mut s = String::from("file://");
    for b in path.as_os_str().as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' | b'/' => {
                s.push(*b as char)
            }
            _ => s.push_str(&format!("%{b:02X}")),
        }
    }
    s
}

/// The path a `file:` URI names. Servers quote other characters than
/// [`uri_of`] does, so locations are compared as paths.
fn path_of(uri: &str) -> Option<PathBuf> {
    let rest = uri.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest).as_bytes();
    let mut out = Vec::with_capacity(rest.len());
    let mut i = 0;
    while i < rest.len() {
        let hex = |b: Option<&u8>| (*b? as char).to_digit(16).map(|d| d as u8);
        match (rest[i], hex(rest.get(i + 1)), hex(rest.get(i + 2))) {
            (b'%', Some(h), Some(l)) => {
                out.push(h * 16 + l);
                i += 3;
            }
            (b, ..) => {
                out.push(b);
                i += 1;
            }
        }
    }
    out.starts_with(b"/")
        .then(|| PathBuf::from(OsString::from_vec(out)))
}

fn clip(s: &str, max: usize) -> &str {
    &s[..s.floor_char_boundary(max)]
}

/// As many of the entries as an answer may carry, and whether any were left
/// out.
fn fit(entries: impl Iterator<Item = Value>, max: usize) -> (Vec<Value>, bool) {
    let mut out = Vec::new();
    let mut bytes = 0;
    for v in entries {
        bytes += v.to_string().len();
        if out.len() == max || bytes > MAX_LIST_BYTES {
            return (out, true);
        }
        out.push(v);
    }
    (out, false)
}

/// Hover text or documentation in any of its forms, as `{kind, value}`.
fn markup(v: &Value) -> Option<Value> {
    fn text(v: &Value) -> Option<(&str, String)> {
        match v {
            // A bare string and a `{language, value}` pair are Markdown.
            Value::String(s) => Some(("markdown", s.clone())),
            Value::Array(parts) => {
                let all: Vec<String> = parts.iter().filter_map(|p| Some(text(p)?.1)).collect();
                Some(("markdown", all.join("\n\n")))
            }
            _ => {
                let value = v["value"].as_str()?;
                match (v["language"].as_str(), v["kind"].as_str()) {
                    (Some(lang), _) => Some(("markdown", format!("```{lang}\n{value}\n```"))),
                    (_, Some("plaintext")) => Some(("plaintext", value.into())),
                    _ => Some(("markdown", value.into())),
                }
            }
        }
    }
    let (kind, value) = text(v)?;
    (!value.trim().is_empty()).then(|| json!({"kind": kind, "value": clip(&value, MAX_TEXT)}))
}

/// The settings a server asked for: `section` is a dotted path into them.
fn section(settings: &Value, section: Option<&str>) -> Value {
    section
        .unwrap_or("")
        .split('.')
        .filter(|k| !k.is_empty())
        .fold(settings, |v, k| &v[k])
        .clone()
}

// ---------------------------------------------------------------- one server

struct Doc {
    /// The file as the client named it, and with symlinks resolved. A server
    /// may report on either.
    abs: PathBuf,
    real: PathBuf,
}

struct Waiting {
    method: &'static str,
    reply: oneshot::Sender<RpcResult<Value>>,
}

pub struct Server {
    name: &'static str,
    root: String,
    dir: PathBuf,
    proc_id: u32,
    procs: Supervisor,
    settings: Value,
    /// What it can do, once it has said so.
    capabilities: OnceLock<Value>,
    /// Its standard input; dropping it asks the server to end.
    input: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
    queued: AtomicUsize,
    /// Requests without an answer yet; `None` once the server has exited.
    waiting: Mutex<Option<HashMap<i64, Waiting>>>,
    next: AtomicI64,
    /// The open files, by the path the client gave.
    docs: Mutex<HashMap<String, Doc>>,
    /// Since when no file has been open.
    unused: Mutex<Instant>,
    /// The last completion list: its number and the server's own items, which
    /// it wants back when asked for the documentation of one.
    list: Mutex<(u64, Vec<Value>)>,
    /// Why it was made to end; empty when that was asked for.
    ending: Mutex<Option<String>>,
    /// The last lines it wrote to standard error.
    said: Mutex<VecDeque<String>>,
}

impl Server {
    fn send(&self, msg: &Value) -> RpcResult<()> {
        let body = msg.to_string();
        let mut buf = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
        buf.extend_from_slice(body.as_bytes());
        let len = buf.len();
        let gone = || RpcError::not_found(format!("{} is not running", self.name));
        let sent = {
            let input = self.input.lock().unwrap();
            let tx = input.as_ref().ok_or_else(gone)?;
            let before = self.queued.fetch_add(len, Ordering::SeqCst);
            if before > 0 && before + len > MAX_QUEUED_BYTES {
                Err(mpsc::error::TrySendError::Full(buf))
            } else {
                tx.try_send(buf)
            }
        };
        match sent {
            Ok(()) => Ok(()),
            Err(mpsc::error::TrySendError::Closed(_)) => Err(gone()),
            // Leaving a message out would leave the server with another text
            // than the editor shows.
            Err(mpsc::error::TrySendError::Full(_)) => {
                self.end("it stopped reading its input");
                let _ = self.procs.signal(self.proc_id, Action::Kill);
                Err(gone())
            }
        }
    }

    fn notify(&self, method: &str, params: Value) -> RpcResult<()> {
        self.send(&json!({"jsonrpc": "2.0", "method": method, "params": params}))
    }

    /// Ask the server something. Only the latest question of a kind matters
    /// to an editor: an earlier one without an answer is cancelled.
    async fn request(
        &self,
        method: &'static str,
        params: Value,
        limit: Duration,
    ) -> RpcResult<Value> {
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (reply, answer) = oneshot::channel();
        let ended = || RpcError::new(codes::CANCELLED, format!("{} has stopped", self.name));
        let mut stale = Vec::new();
        {
            let mut w = self.waiting.lock().unwrap();
            let w = w.as_mut().ok_or_else(ended)?;
            stale.extend(w.extract_if(|_, old| old.method == method));
            w.insert(id, Waiting { method, reply });
        }
        for (id, old) in stale {
            let e = RpcError::new(codes::CANCELLED, "a newer request took its place");
            let _ = old.reply.send(Err(e));
            self.notify("$/cancelRequest", json!({"id": id}))?;
        }
        self.send(&json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}))?;
        match tokio::time::timeout(limit, answer).await {
            Ok(r) => r.unwrap_or_else(|_| Err(ended())),
            Err(_) => {
                if let Some(w) = self.waiting.lock().unwrap().as_mut() {
                    w.remove(&id);
                }
                self.notify("$/cancelRequest", json!({"id": id}))?;
                Err(RpcError::new(
                    codes::TIMEOUT,
                    format!("{} did not answer within {}s", self.name, limit.as_secs()),
                ))
            }
        }
    }

    /// Make the server end, for a reason the user should hear about.
    fn end(&self, why: &str) {
        self.ending.lock().unwrap().get_or_insert(why.into());
        self.input.lock().unwrap().take();
    }

    /// Ask the server to end. At the end of its input it exits and removes
    /// its temporary files; one that does not is killed.
    fn stop(self: &Arc<Self>) {
        self.end("");
        let s = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(STOP_GRACE).await;
            let _ = s.procs.signal(s.proc_id, Action::Kill);
        });
    }

    fn is_ready(&self) -> bool {
        self.capabilities.get().is_some() && self.input.lock().unwrap().is_some()
    }

    fn uri(&self, path: &str) -> RpcResult<String> {
        self.docs
            .lock()
            .unwrap()
            .get(path)
            .map(|d| uri_of(&d.abs))
            .ok_or_else(|| {
                RpcError::not_found(format!("{path} is not open in the language server"))
            })
    }

    fn open(&self, path: String, doc: Doc, version: i64, text: &str) -> RpcResult<()> {
        let uri = uri_of(&doc.abs);
        let known = {
            let mut docs = self.docs.lock().unwrap();
            if docs.len() >= MAX_DOCS && !docs.contains_key(&path) {
                return Err(RpcError::new(codes::BUSY, "too many Python files are open"));
            }
            docs.insert(path, doc).is_some()
        };
        if known {
            self.notify(
                "textDocument/didClose",
                json!({"textDocument": {"uri": uri}}),
            )?;
        }
        self.notify(
            "textDocument/didOpen",
            json!({"textDocument": {"uri": uri, "languageId": "python", "version": version, "text": text}}),
        )
    }

    fn close(&self, docs: Vec<Doc>) -> RpcResult<()> {
        *self.unused.lock().unwrap() = Instant::now();
        for d in docs {
            let uri = uri_of(&d.abs);
            self.notify(
                "textDocument/didClose",
                json!({"textDocument": {"uri": uri}}),
            )?;
        }
        Ok(())
    }

    /// Tell the server about files another program changed. The ones that are
    /// open it knows from the editor.
    fn files_changed(&self, paths: &[&str]) {
        let changes: Vec<Value> = {
            let docs = self.docs.lock().unwrap();
            paths
                .iter()
                .map(|p| self.dir.join(p))
                .filter(|p| !docs.values().any(|d| d.abs == *p || d.real == *p))
                // "Created" also for a file that was there before: basedpyright
                // looks again for modules it had not found only after that.
                .map(|p| json!({"uri": uri_of(&p), "type": if p.exists() { 1 } else { 3 }}))
                .collect()
        };
        if !changes.is_empty() {
            let _ = self.notify(
                "workspace/didChangeWatchedFiles",
                json!({"changes": changes}),
            );
        }
    }

    /// The problems a server published for an open file, as the client gets
    /// them. Hints (severity 4: unused code, shown greyed out elsewhere) are
    /// left out.
    fn problems(&self, p: &Value) -> Option<Value> {
        let at = path_of(p["uri"].as_str()?)?;
        let path = {
            let docs = self.docs.lock().unwrap();
            let (path, _) = docs.iter().find(|(_, d)| d.abs == at || d.real == at)?;
            path.clone()
        };
        let found = p["diagnostics"].as_array()?.iter().filter_map(|d| {
            let severity = d["severity"].as_u64().unwrap_or(1);
            let range: Range = serde_json::from_value(d["range"].clone()).ok()?;
            let code = match &d["code"] {
                Value::String(s) => Some(clip(s, 200).to_string()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            };
            (severity < 4).then(|| {
                json!({
                    "range": range, "severity": severity, "code": code,
                    "source": d["source"].as_str().map(|s| clip(s, 200)),
                    "message": clip(d["message"].as_str().unwrap_or(""), 1000),
                })
            })
        });
        let (problems, truncated) = fit(found, MAX_PROBLEMS);
        Some(json!({
            "root": self.root, "path": path, "version": p["version"].as_i64(),
            "server": self.name, "problems": problems, "truncated": truncated,
        }))
    }

    /// Answer a request the server makes. It gets its settings; anything that
    /// would have the editor do something is refused.
    fn answer(&self, id: &Value, method: &str, p: &Value) {
        let mut msg = json!({"jsonrpc": "2.0", "id": id});
        match method {
            "workspace/configuration" => {
                let items = p["items"].as_array().map_or(&[][..], Vec::as_slice);
                msg["result"] = items
                    .iter()
                    .map(|i| section(&self.settings, i["section"].as_str()))
                    .collect();
            }
            "client/registerCapability"
            | "client/unregisterCapability"
            | "window/workDoneProgress/create" => msg["result"] = Value::Null,
            _ => msg["error"] = json!({"code": -32601, "message": "not supported"}),
        }
        let _ = self.send(&msg);
    }

    fn settle(&self, id: &Value, r: RpcResult<Value>) {
        let Some(id) = id.as_i64() else { return };
        let w = self
            .waiting
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|w| w.remove(&id));
        if let Some(w) = w {
            let _ = w.reply.send(r);
        }
    }

    /// Handle what the server writes until it ends or breaks the protocol.
    async fn listen(&self, stdout: impl AsyncBufRead + Unpin, out: &Outbox) -> Result<(), String> {
        let mut stdout = stdout;
        while let Some(frame) = read_frame(&mut stdout).await? {
            let body = match frame {
                Frame::Body(b) => b,
                Frame::Oversize(n) => {
                    // Whose answer it was is inside the message.
                    log(&format!("{}: dropped a message of {n} bytes", self.name));
                    let e = RpcError::new(
                        codes::TOO_LARGE,
                        format!("{} answered with {n} bytes, over the limit", self.name),
                    );
                    if let Some(w) = self.waiting.lock().unwrap().as_mut() {
                        for (_, w) in w.drain() {
                            let _ = w.reply.send(Err(e.clone()));
                        }
                    }
                    continue;
                }
            };
            let mut m: Value = serde_json::from_slice(&body)
                .map_err(|e| format!("it sent a message that is not JSON: {e}"))?;
            match (m["method"].as_str(), m.get("id")) {
                (Some(method), Some(id)) => self.answer(id, method, &m["params"]),
                (Some("textDocument/publishDiagnostics"), None) => {
                    if let Some(p) = self.problems(&m["params"]) {
                        out.event("lsp.problems", p).await;
                    }
                }
                (None, Some(id)) => {
                    let id = id.clone();
                    let r = match m["error"]["message"].as_str() {
                        Some(e) => Err(RpcError::new(
                            codes::COMMAND_FAILED,
                            format!("{}: {}", self.name, clip(e, 600)),
                        )),
                        None => Ok(m["result"].take()),
                    };
                    self.settle(&id, r);
                }
                _ => {}
            }
        }
        Ok(())
    }

    fn last_words(&self) -> String {
        let said = self.said.lock().unwrap();
        said.iter()
            .map(String::as_str)
            .collect::<Vec<_>>()
            .join(" ")
    }
}

// ---------------------------------------------------------------- all servers

pub struct Servers {
    /// By workspace root, from the start of a server until it has exited.
    running: Mutex<HashMap<String, Arc<Server>>>,
    /// Held while one starts, so that two requests do not start two.
    starting: tokio::sync::Mutex<()>,
    /// How long a server without an open file is kept.
    idle: Duration,
}

impl Servers {
    pub fn new() -> Self {
        // For tests, which cannot wait ten minutes.
        let idle = std::env::var("KS_LSP_IDLE_S")
            .ok()
            .and_then(|s| s.parse().ok())
            .map_or(IDLE, Duration::from_secs);
        Servers {
            running: Mutex::default(),
            starting: tokio::sync::Mutex::default(),
            idle,
        }
    }

    fn all(&self) -> Vec<Arc<Server>> {
        self.running.lock().unwrap().values().cloned().collect()
    }

    fn get(&self, root: &str) -> Option<Arc<Server>> {
        let s = self.running.lock().unwrap().get(root).cloned();
        s.filter(|s| s.is_ready())
    }

    fn need(&self, root: &str) -> RpcResult<Arc<Server>> {
        self.get(root)
            .ok_or_else(|| RpcError::not_found("no language server is running for this workspace"))
    }

    /// Files that changed on disk, as `(root, path)`.
    pub fn files_changed<'a>(&self, changes: impl Iterator<Item = (&'a str, &'a str)> + Clone) {
        for s in self.all() {
            let python = |p: &str| p.ends_with(".py") || p.ends_with(".pyi");
            let paths: Vec<&str> = changes
                .clone()
                .filter(|(root, p)| *root == s.root && python(p))
                .map(|(_, p)| p)
                .collect();
            if s.is_ready() && !paths.is_empty() {
                s.files_changed(&paths);
            }
        }
    }

    /// Stop the servers that have had no open file for a while.
    pub fn stop_unused(&self) {
        for s in self.all() {
            let unused = s.docs.lock().unwrap().is_empty()
                && s.unused.lock().unwrap().elapsed() >= self.idle;
            if s.is_ready() && unused {
                log(&format!("{}: no open file, stopping", s.name));
                s.stop();
            }
        }
    }

    /// Stop every server; they get a moment to end by themselves.
    pub async fn stop_all(&self) {
        for s in self.all() {
            s.stop();
        }
        for _ in 0..25 {
            if self.running.lock().unwrap().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

/// Start the first server that is installed; `None` when there is none.
async fn launch(ctx: &Arc<Ctx>, root: &Root) -> RpcResult<Option<Arc<Server>>> {
    if ctx.is_stopping() {
        return Err(RpcError::new(codes::CANCELLED, "the runtime is stopping"));
    }
    let Some((name, program, args, mut cmd)) = SERVERS.iter().find_map(|(name, program, args)| {
        Some((*name, *program, *args, code::tool(ctx, program, root, "")?))
    }) else {
        return Ok(None);
    };
    cmd.args(args).current_dir("/").stdin(Stdio::piped());
    util::new_session(&mut cmd);
    let (mut child, owned) = util::spawn_owned(|| cmd.spawn(), |c| c.id()).map_err(|e| {
        RpcError::new(
            codes::COMMAND_FAILED,
            format!("cannot start {program}: {e}"),
        )
    })?;
    let argv = std::iter::once(&program).chain(args);
    let proc_id = ctx.procs.register(
        child.id().map_or(-1, |p| p as i32),
        "language server",
        name,
        argv.map(|a| a.to_string()).collect(),
        "/",
        json!({"root": root.id}),
    );
    let (init, settings) = options(name, ctx.cfg.python.as_deref());
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(MAX_QUEUED);
    let server = Arc::new(Server {
        name,
        root: root.id.clone(),
        dir: root.path.clone(),
        proc_id,
        procs: ctx.procs.clone(),
        settings,
        capabilities: OnceLock::new(),
        input: Mutex::new(Some(tx)),
        queued: AtomicUsize::new(0),
        waiting: Mutex::new(Some(HashMap::new())),
        next: AtomicI64::new(1),
        docs: Mutex::default(),
        unused: Mutex::new(Instant::now()),
        list: Mutex::default(),
        ending: Mutex::default(),
        said: Mutex::default(),
    });
    let running = &ctx.lsp.running;
    running
        .lock()
        .unwrap()
        .insert(root.id.clone(), server.clone());

    let mut stdin = child.stdin.take().expect("piped");
    let s = server.clone();
    tokio::spawn(async move {
        while let Some(buf) = rx.recv().await {
            if stdin.write_all(&buf).await.is_err() {
                return;
            }
            s.queued.fetch_sub(buf.len(), Ordering::SeqCst);
        }
    });
    let stderr = child.stderr.take().expect("piped");
    let s = server.clone();
    let stderr = tokio::spawn(async move {
        let mut stderr = BufReader::new(stderr);
        let mut line = Vec::new();
        // A line without an end is taken in pieces.
        while let Ok(1..) = (&mut stderr)
            .take(MAX_HEADER)
            .read_until(b'\n', &mut line)
            .await
        {
            let text = String::from_utf8_lossy(&line);
            let mut said = s.said.lock().unwrap();
            if !text.trim().is_empty() {
                said.push_back(clip(text.trim(), 300).into());
            }
            while said.len() > 3 {
                said.pop_front();
            }
            line.clear();
        }
    });
    let stdout = BufReader::new(child.stdout.take().expect("piped"));
    let (s, out) = (server.clone(), ctx.out.clone());
    tokio::spawn(async move {
        if let Err(why) = s.listen(stdout, &out).await {
            s.end(&why);
            let _ = s.procs.signal(s.proc_id, Action::Kill);
        }
    });
    let (s, c) = (server.clone(), ctx.clone());
    tokio::spawn(async move {
        let status = child.wait().await.ok();
        drop(owned);
        // A launcher can exit before the server it started.
        let _ = s.procs.signal(proc_id, Action::Kill);
        let code = status.and_then(|s| s.code());
        let signal = status.and_then(|s| {
            portable_pty::ExitStatus::from(s)
                .signal()
                .map(str::to_string)
        });
        s.procs.mark_exited(proc_id, code, signal.clone());
        let _ = tokio::time::timeout(Duration::from_millis(200), stderr).await;
        exited(&c, &s, code, signal).await;
    });

    let uri = uri_of(&root.path);
    let hello = json!({
        "processId": null,
        "clientInfo": {"name": "KernelStudio", "version": env!("CARGO_PKG_VERSION")},
        "rootUri": uri,
        "rootPath": root.path,
        "workspaceFolders": [{"uri": uri, "name": root.label}],
        "initializationOptions": init,
        "capabilities": {
            "general": {"positionEncodings": ["utf-16"]},
            "workspace": {"configuration": true, "workspaceFolders": true, "didChangeWatchedFiles": {}},
            "textDocument": {
                "synchronization": {},
                "publishDiagnostics": {"versionSupport": true},
                "completion": {"contextSupport": true, "completionItem": {
                    "snippetSupport": false,
                    "documentationFormat": ["markdown", "plaintext"],
                    "resolveSupport": {"properties": ["documentation", "detail"]},
                }},
                "hover": {"contentFormat": ["markdown", "plaintext"]},
                "definition": {"linkSupport": false},
            },
        },
    });
    let started = server.request("initialize", hello, START_TIMEOUT).await;
    let r = match started {
        Ok(r) => r,
        Err(e) => {
            server.stop();
            let said = server.last_words();
            return Err(RpcError::new(
                codes::COMMAND_FAILED,
                format!("{program} did not start: {} {said}", e.message),
            ));
        }
    };
    let can = &r["capabilities"];
    let has = |k: &str| !matches!(can[k], Value::Null | Value::Bool(false));
    let sync = can["textDocumentSync"]["change"]
        .as_u64()
        .or(can["textDocumentSync"].as_u64());
    server.notify("initialized", json!({}))?;
    let _ = server.capabilities.set(json!({
        "textDocumentSync": sync.unwrap_or(1),
        "completionProvider": has("completionProvider").then(|| {
            json!({"triggerCharacters": can["completionProvider"]["triggerCharacters"]})
        }),
        "hoverProvider": has("hoverProvider"),
        "definitionProvider": has("definitionProvider"),
    }));
    log(&format!("{name} started for root {:?}", root.id));
    Ok(Some(server))
}

/// The process is gone: fail what waits for it, and say so if nobody asked
/// for it.
async fn exited(ctx: &Ctx, s: &Arc<Server>, code: Option<i32>, signal: Option<String>) {
    s.input.lock().unwrap().take();
    s.waiting.lock().unwrap().take();
    {
        let mut running = ctx.lsp.running.lock().unwrap();
        if running.get(&s.root).is_some_and(|r| Arc::ptr_eq(r, s)) {
            running.remove(&s.root);
        }
    }
    let why = match s.ending.lock().unwrap().clone() {
        Some(why) => why,
        None => {
            let how = signal.unwrap_or_else(|| format!("exit code {}", code.unwrap_or(-1)));
            format!("it exited ({how}). {}", s.last_words())
        }
    };
    log(&format!("{} ended: {why}", s.name));
    // One that never got going is reported by `lsp.start`.
    if !why.is_empty() && s.capabilities.get().is_some() && !ctx.is_stopping() {
        ctx.out
            .event(
                "lsp.exited",
                json!({"root": s.root, "server": s.name, "message": why.trim()}),
            )
            .await;
    }
}

// ---------------------------------------------------------------- requests

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Start {
    root: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Open {
    root: String,
    path: String,
    version: i64,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    root: String,
    path: String,
    version: i64,
    changes: Vec<Change>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Close {
    root: String,
    path: String,
}

/// A place in an open file. Lines count from 0; characters are UTF-16 code
/// units, as in the browser and in the Language Server Protocol.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct At {
    root: String,
    path: String,
    position: Position,
    /// The character that asked for completion, when it was not the user.
    #[serde(default)]
    trigger: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Item {
    root: String,
    list: u64,
    index: usize,
}

async fn start(ctx: &Arc<Ctx>, p: Start) -> RpcResult<Reply> {
    ctx.require("terminal")?;
    let root = ctx.root(&p.root)?;
    let _one = ctx.lsp.starting.lock().await;
    let server = match ctx.lsp.get(&root.id) {
        // The page was loaded again and opens its files itself.
        Some(s) => {
            let docs = std::mem::take(&mut *s.docs.lock().unwrap());
            s.close(docs.into_values().collect())?;
            s
        }
        None => match launch(ctx, root).await? {
            Some(s) => s,
            None => return Ok(json!({"server": null, "hint": HINT}).into()),
        },
    };
    Ok(json!({"server": server.name, "capabilities": server.capabilities.get()}).into())
}

async fn ask(ctx: &Ctx, method: &'static str, p: &At) -> RpcResult<(Arc<Server>, Value)> {
    let s = ctx.lsp.need(&p.root)?;
    let uri = s.uri(&p.path)?;
    let mut q = json!({"textDocument": {"uri": uri}, "position": p.position});
    if method == "textDocument/completion" {
        q["context"] = match &p.trigger {
            Some(c) => json!({"triggerKind": 2, "triggerCharacter": c}),
            None => json!({"triggerKind": 1}),
        };
    }
    let r = s.request(method, q, REQUEST_TIMEOUT).await?;
    Ok((s, r))
}

/// The fields of a completion item that the editor uses.
fn brief(item: &Value) -> Value {
    let mut o = serde_json::Map::new();
    for k in [
        "label",
        "kind",
        "sortText",
        "filterText",
        "insertText",
        "detail",
    ] {
        if item[k].is_string() || item[k].is_u64() {
            o.insert(k.into(), item[k].clone());
        }
    }
    if let Some(t) = item["textEdit"]["newText"].as_str() {
        o.insert("textEditText".into(), t.into());
    }
    Value::Object(o)
}

async fn complete(ctx: &Ctx, p: At) -> RpcResult<Reply> {
    let (s, mut r) = ask(ctx, "textDocument/completion", &p).await?;
    let mut incomplete = r["isIncomplete"].as_bool().unwrap_or(false);
    let list = if r.is_array() {
        &mut r
    } else {
        &mut r["items"]
    };
    let mut items = match list.take() {
        Value::Array(v) => v,
        _ => Vec::new(),
    };
    if items.len() > MAX_ITEMS {
        let key = |i: &Value| {
            i["sortText"]
                .as_str()
                .or(i["label"].as_str())
                .map(String::from)
        };
        items.sort_by_cached_key(key);
    }
    // What the completed text replaces: one range for the whole list.
    let range = items
        .iter()
        .find_map(|i| serde_json::from_value::<Range>(i["textEdit"]["range"].clone()).ok());
    let (shown, cut) = fit(items.iter().map(brief), MAX_ITEMS);
    incomplete |= cut;
    items.truncate(shown.len());
    let number = {
        let mut last = s.list.lock().unwrap();
        *last = (last.0 + 1, items);
        last.0
    };
    let mut v = json!({"list": number, "isIncomplete": incomplete, "items": shown});
    if let Some(range) = range {
        v["itemDefaults"] = json!({"editRange": range});
    }
    Ok(v.into())
}

async fn describe(ctx: &Ctx, p: Item) -> RpcResult<Reply> {
    let s = ctx.lsp.need(&p.root)?;
    let item = {
        let last = s.list.lock().unwrap();
        let item = last.1.get(p.index).filter(|_| last.0 == p.list);
        item.cloned()
            .ok_or_else(|| RpcError::not_found("the completion list has changed"))?
    };
    let r = s
        .request("completionItem/resolve", item, REQUEST_TIMEOUT)
        .await?;
    Ok(json!({"documentation": markup(&r["documentation"])}).into())
}

async fn hover(ctx: &Ctx, p: At) -> RpcResult<Reply> {
    let (_, r) = ask(ctx, "textDocument/hover", &p).await?;
    let hover = markup(&r["contents"]).map(|contents| {
        let range: Option<Range> = serde_json::from_value(r["range"].clone()).ok();
        match range {
            Some(range) => json!({"contents": contents, "range": range}),
            None => json!({"contents": contents}),
        }
    });
    Ok(json!({"hover": hover}).into())
}

/// Where a location is for the client: a file it can open through workspace
/// confinement, or only a path to show.
fn target(ctx: &Ctx, abs: &Path, at: Position) -> Value {
    let inside = ctx.roots.iter().find_map(|root| {
        let res = resolve(root, &root.rel_of(abs)?, true, OFlags::PATH).ok()?;
        res.file().ok()?;
        Some(json!({"root": root.id, "path": res.rel, "position": at}))
    });
    inside.unwrap_or_else(|| json!({"outside": abs.to_string_lossy(), "position": at}))
}

async fn definition(ctx: &Arc<Ctx>, p: At) -> RpcResult<Reply> {
    let (_, r) = ask(ctx, "textDocument/definition", &p).await?;
    let list = match r {
        Value::Array(v) => v,
        one => vec![one],
    };
    let found: Vec<(PathBuf, Position)> = list
        .iter()
        .filter_map(|l| {
            let uri = l["uri"].as_str().or(l["targetUri"].as_str())?;
            let range = l.get("range").or(l.get("targetSelectionRange"))?;
            let at = serde_json::from_value(range["start"].clone()).ok()?;
            Some((path_of(uri)?, at))
        })
        .take(MAX_TARGETS)
        .collect();
    let ctx = ctx.clone();
    let targets: Vec<Value> = tokio::task::spawn_blocking(move || {
        found.iter().map(|(p, at)| target(&ctx, p, *at)).collect()
    })
    .await
    .map_err(|e| RpcError::internal(format!("definition task failed: {e}")))?;
    Ok(json!({"targets": targets}).into())
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "lsp.start" => start(ctx, params(p)?).await,
        "lsp.stop" => {
            for s in ctx.lsp.all() {
                s.stop();
            }
            Ok(json!({}).into())
        }
        "lsp.complete" => complete(ctx, params(p)?).await,
        "lsp.describe" => describe(ctx, params(p)?).await,
        "lsp.hover" => hover(ctx, params(p)?).await,
        "lsp.definition" => definition(ctx, params(p)?).await,
        _ => Err(unknown(m)),
    }
}

/// The text of open files. These are notes because notes are handled in the
/// order they arrive: a request sent after one is answered for the new text.
/// Without a running server there is nobody to tell; the client learns that
/// from `lsp.exited`.
pub fn note(ctx: &Ctx, m: &str, p: Value) -> RpcResult<()> {
    match m {
        "lsp.open" => {
            let p: Open = params(p)?;
            let root = ctx.root(&p.root)?;
            let res = resolve(root, &p.path, true, OFlags::PATH)?;
            if !code::is_python(res.name()?) {
                return Err(RpcError::bad_request("only Python files are opened"));
            }
            let rel: PathBuf = components(&p.path)?.iter().collect();
            let doc = Doc {
                abs: root.path.join(rel),
                real: root.abs(&res.rel),
            };
            match ctx.lsp.get(&p.root) {
                Some(s) => s.open(p.path, doc, p.version, &p.text),
                None => Ok(()),
            }
        }
        "lsp.change" => {
            let p: Edit = params(p)?;
            let Some(s) = ctx.lsp.get(&p.root) else {
                return Ok(());
            };
            let uri = s.uri(&p.path)?;
            s.notify(
                "textDocument/didChange",
                json!({"textDocument": {"uri": uri, "version": p.version}, "contentChanges": p.changes}),
            )
        }
        "lsp.close" => {
            let p: Close = params(p)?;
            let Some(s) = ctx.lsp.get(&p.root) else {
                return Ok(());
            };
            let doc = s.docs.lock().unwrap().remove(&p.path);
            s.close(doc.into_iter().collect())
        }
        _ => Err(unknown(m)),
    }
}
