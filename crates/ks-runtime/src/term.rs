//! PTY terminals with bounded scrollback and credit-based flow control.
//!
//! Per terminal:
//! * a **reader thread** pulls PTY output into a small bounded channel; when
//!   the channel is full it stops reading, so the kernel PTY buffer fills and
//!   the program blocks on write (natural backpressure);
//! * a **stream task** owns the scrollback ring and the credit window. It
//!   forwards output live while the client has acknowledged recent bytes;
//!   once more than [`WINDOW`] bytes are unacknowledged the terminal is
//!   *lagged*: output keeps landing in the ring (so the program keeps
//!   running) but reads are rate-limited to [`LAG_RATE`], and when the client
//!   has caught up (at most [`ACK_SLACK`] unacknowledged) it receives one
//!   `term.resync` with the newest [`RESYNC_TAIL`] bytes of the ring instead
//!   of the backlog. A flooding terminal therefore cannot starve the shared
//!   output channel or other terminals, and memory stays bounded;
//! * the ring also remembers the **sizes** the output was produced at, so
//!   `term.attach` and `term.resync` let a view replay it exactly (resize,
//!   write, resize, write ...) even when it was resized meanwhile;
//! * a **writer thread** writes input, with a bounded queue so a program that
//!   never reads stdin cannot block the runtime;
//! * a **waiter thread** reports the exit status.

use std::collections::{BTreeMap, VecDeque};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ks_protocol::codes;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use rustix::process::{Pid, Signal};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::sync::{mpsc, oneshot};
use tokio::time::Instant;

use crate::error::{RpcError, RpcResult};
use crate::fs::confine::resolve;
use crate::proc::{Action, now_ms};
use crate::server::{Ctx, PathRef, Reply, params, unknown};

/// Scrollback kept per terminal for reattach and resync.
pub const RING_CAP: usize = 2 * 1024 * 1024;
/// Unacknowledged bytes allowed in flight before a terminal is lagged.
pub const WINDOW: u64 = 1024 * 1024;
/// Read rate (bytes/s) while lagged: bounds the runtime CPU a flooding
/// program can cost (output beyond the client's pace is only kept in the
/// ring), roughly the speed of a native terminal emulator.
pub const LAG_RATE: u64 = 32 * 1024 * 1024;
/// Largest `term.resync` snapshot. Well under [`WINDOW`], so live streaming
/// resumes right after a resync instead of lagging again at once (which,
/// with whole-ring snapshots, turned a flood into a loop of 2 MiB resends).
pub const RESYNC_TAIL: usize = 256 * 1024;
/// Clients may hold back acks for less than this many bytes for a while
/// (the IDE waits up to 200 ms, so typing costs one kernel message per key,
/// not two). A lagging terminal resyncs once no more than this is unacked,
/// instead of waiting for the last held-back ack.
pub const ACK_SLACK: u64 = 16 * 1024;
const READ_CHUNK: usize = 64 * 1024;
const MAX_TERMINALS: usize = 32;
const INPUT_QUEUE: usize = 256;

/// Most size changes remembered for replay; older ones are forgotten (the
/// oldest bytes then replay at the oldest remembered size).
const MAX_SIZES: usize = 256;

enum Ctl {
    Ack(u64),
    Attach(oneshot::Sender<Snapshot>),
    Resize(u16, u16),
    Exited(Option<i32>, Option<String>),
}

/// Recent output plus the terminal sizes it was produced at, so a view can
/// replay it exactly: resize to each size, then write the bytes that follow.
struct Snapshot {
    data: Vec<u8>,
    /// `[offset into data, cols, rows]`, offsets ascending.
    sizes: Vec<[u64; 3]>,
}

pub struct Term {
    pub id: u32,
    pub name: Mutex<String>,
    pub kind: String,
    pub meta: Value,
    pub proc_id: u32,
    pub pid: i32,
    pub cwd: String,
    pub argv: Vec<String>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    input: std::sync::mpsc::SyncSender<Vec<u8>>,
    ctl: mpsc::Sender<Ctl>,
    size: Mutex<(u16, u16)>,
    exit: Arc<Mutex<Option<(Option<i32>, Option<String>)>>>,
    created_ms: i64,
}

impl Term {
    pub fn info(&self) -> Value {
        let (cols, rows) = *self.size.lock().unwrap();
        let exit = self.exit.lock().unwrap().clone();
        json!({
            "id": self.id, "name": *self.name.lock().unwrap(), "kind": self.kind, "meta": self.meta,
            "pid": self.pid, "proc_id": self.proc_id, "cwd": self.cwd, "argv": self.argv,
            "cols": cols, "rows": rows, "created_ms": self.created_ms,
            "state": if exit.is_some() { "exited" } else { "running" },
            "exit_code": exit.as_ref().and_then(|e| e.0), "signal": exit.and_then(|e| e.1),
        })
    }

    pub fn running(&self) -> bool {
        self.exit.lock().unwrap().is_none()
    }

    /// Whether a foreground job other than the shell itself is running.
    fn busy(&self) -> bool {
        if !self.running() {
            return false;
        }
        if self.kind != "shell" {
            return true;
        }
        match self.master.lock().unwrap().process_group_leader() {
            Some(pg) => pg != self.pid,
            None => false,
        }
    }
}

#[derive(Default)]
pub struct Terminals {
    map: Mutex<BTreeMap<u32, Arc<Term>>>,
    next: AtomicU32,
}

impl Terminals {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, id: u32) -> RpcResult<Arc<Term>> {
        self.map
            .lock()
            .unwrap()
            .get(&id)
            .cloned()
            .ok_or_else(|| RpcError::not_found(format!("no terminal {id}")))
    }

    pub fn list(&self) -> Vec<Arc<Term>> {
        self.map.lock().unwrap().values().cloned().collect()
    }

    fn remove(&self, id: u32) {
        self.map.lock().unwrap().remove(&id);
    }
}

/// What to run in a new terminal.
pub struct SpawnSpec {
    pub kind: String,
    pub name: String,
    /// Program and arguments; empty means the user's login shell.
    pub argv: Vec<OsString>,
    pub cwd: PathBuf,
    pub env: Vec<(String, String)>,
    pub meta: Value,
    pub cols: u16,
    pub rows: u16,
}

/// The kernel interpreter's environment, when it is a virtualenv or a conda
/// environment: `(bin dir, env root, is_venv)`. Terminals get it first on PATH,
/// as an editor activates its selected interpreter, so `python` and `pip` in a
/// terminal match the notebook. A system interpreter (/usr/bin/python3) is not
/// an environment and changes nothing.
fn python_env(ctx: &Ctx) -> Option<(PathBuf, PathBuf, bool)> {
    let bin = ctx.cfg.python.as_deref()?.parent()?.to_path_buf();
    let root = bin.parent()?.to_path_buf();
    if root.join("pyvenv.cfg").is_file() {
        Some((bin, root, true))
    } else if root.join("conda-meta").is_dir() {
        Some((bin, root, false))
    } else {
        None
    }
}

/// Environment for child processes: PATH (see [`child_path`]) plus the
/// interpreter variables. Shell startup files that rewrite PATH (pyenv or
/// conda init in ~/.bashrc) still take precedence in interactive shells.
pub fn child_env(ctx: &Ctx) -> Vec<(OsString, OsString)> {
    let mut env = vec![("PATH".into(), child_path(ctx))];
    if let Some(py) = &ctx.cfg.python {
        env.push(("KERNELSTUDIO_PYTHON".into(), py.clone().into_os_string()));
    }
    if let Some((_, root, true)) = python_env(ctx) {
        env.push(("VIRTUAL_ENV".into(), root.into_os_string()));
    }
    env
}

/// PATH for child processes: the kernel environment's bin directory first
/// (if the kernel runs in a venv/conda env), then the runtime's PATH, then the
/// provider's extra directories and common per-user install locations (npm -g
/// prefixes, ~/.local/bin), appended so they never shadow system binaries.
pub fn child_path(ctx: &Ctx) -> OsString {
    let mut dirs: Vec<PathBuf> = python_env(ctx)
        .map(|(bin, _, _)| vec![bin])
        .unwrap_or_default();
    for d in std::env::var_os("PATH")
        .iter()
        .flat_map(std::env::split_paths)
    {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    let mut extra = ctx.cfg.extra_path.clone();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for d in [
            ".local/bin",
            ".npm-global/bin",
            "bin",
            ".claude/local",
            ".opencode/bin",
            ".cargo/bin",
        ] {
            extra.push(home.join(d));
        }
    }
    extra.push("/usr/local/bin".into());
    for d in extra {
        if !dirs.contains(&d) {
            dirs.push(d);
        }
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

fn default_shell() -> (OsString, Vec<OsString>) {
    let candidates = [
        std::env::var_os("SHELL"),
        Some("/bin/bash".into()),
        Some("/bin/sh".into()),
    ];
    for c in candidates.into_iter().flatten() {
        if Path::new(&c).is_file() {
            let login =
                c.to_string_lossy().ends_with("bash") || c.to_string_lossy().ends_with("zsh");
            return (c, if login { vec!["-l".into()] } else { vec![] });
        }
    }
    ("/bin/sh".into(), vec![])
}

pub fn spawn(ctx: &Arc<Ctx>, spec: SpawnSpec) -> RpcResult<Arc<Term>> {
    let running = ctx.terms.list().iter().filter(|t| t.running()).count();
    if running >= MAX_TERMINALS {
        return Err(RpcError::new(
            codes::BUSY,
            format!("at most {MAX_TERMINALS} terminals can run at once"),
        )
        .hint("Close terminals you no longer need."));
    }
    let size = PtySize {
        rows: spec.rows.clamp(2, 500),
        cols: spec.cols.clamp(10, 1000),
        pixel_width: 0,
        pixel_height: 0,
    };
    let pair = native_pty_system().openpty(size).map_err(|e| {
        RpcError::internal(format!("cannot open a pseudo-terminal: {e}"))
            .hint("The environment may not provide /dev/ptmx.")
    })?;

    let (prog, args) = if spec.argv.is_empty() {
        default_shell()
    } else {
        (spec.argv[0].clone(), spec.argv[1..].to_vec())
    };
    let mut cmd = CommandBuilder::new(&prog);
    cmd.args(&args);
    cmd.cwd(&spec.cwd);
    cmd.env_remove("KS_PARENT_PID");
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("KERNELSTUDIO", "1");
    cmd.env("KERNELSTUDIO_DATA_DIR", &ctx.cfg.data_dir);
    for (k, v) in child_env(ctx) {
        cmd.env(k, v);
    }
    for (k, v) in &spec.env {
        cmd.env(k, v);
    }
    let argv_display: Vec<String> = std::iter::once(&prog)
        .chain(args.iter())
        .map(|a| a.to_string_lossy().into_owned())
        .collect();

    let (mut child, owned) =
        crate::util::spawn_owned(|| pair.slave.spawn_command(cmd), |c| c.process_id()).map_err(
            |e| {
                RpcError::new(
                    codes::COMMAND_FAILED,
                    format!("cannot start {}: {e}", prog.to_string_lossy()),
                )
                .hint("Check that the program is installed and on PATH.")
            },
        )?;
    // The parent must not hold the slave open, or EOF never arrives.
    drop(pair.slave);
    let pid = child.process_id().map(|p| p as i32).unwrap_or(-1);
    let reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| RpcError::internal(e.to_string()))?;
    let mut writer = pair
        .master
        .take_writer()
        .map_err(|e| RpcError::internal(e.to_string()))?;

    let id = ctx.terms.next.fetch_add(1, Ordering::Relaxed) + 1;
    let cwd = spec.cwd.to_string_lossy().into_owned();
    let proc_id = ctx.procs.register(
        pid,
        &spec.kind,
        &spec.name,
        argv_display.clone(),
        &cwd,
        json!({"terminal": id}),
    );

    let (input_tx, input_rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(INPUT_QUEUE);
    let (ctl_tx, ctl_rx) = mpsc::channel::<Ctl>(256);
    let (data_tx, data_rx) = mpsc::channel::<Vec<u8>>(4);
    let exit = Arc::new(Mutex::new(None));

    let term = Arc::new(Term {
        id,
        name: Mutex::new(spec.name.clone()),
        kind: spec.kind.clone(),
        meta: spec.meta.clone(),
        proc_id,
        pid,
        cwd,
        argv: argv_display,
        master: Mutex::new(pair.master),
        input: input_tx,
        ctl: ctl_tx.clone(),
        size: Mutex::new((size.cols, size.rows)),
        exit: exit.clone(),
        created_ms: now_ms(),
    });
    ctx.terms.map.lock().unwrap().insert(id, term.clone());

    std::thread::Builder::new()
        .name(format!("ks-pty-read-{id}"))
        .spawn(move || read_loop(reader, data_tx))
        .map_err(|e| RpcError::internal(e.to_string()))?;
    std::thread::Builder::new()
        .name(format!("ks-pty-write-{id}"))
        .spawn(move || {
            while let Ok(buf) = input_rx.recv() {
                if writer.write_all(&buf).and_then(|_| writer.flush()).is_err() {
                    break;
                }
            }
        })
        .map_err(|e| RpcError::internal(e.to_string()))?;
    let procs = ctx.procs.clone();
    std::thread::Builder::new()
        .name(format!("ks-pty-wait-{id}"))
        .spawn(move || {
            let waited = child.wait();
            drop(owned);
            let (code, sig) = match waited {
                Ok(st) => (
                    if st.signal().is_some() {
                        None
                    } else {
                        Some(st.exit_code() as i32)
                    },
                    st.signal().map(str::to_string),
                ),
                Err(_) => (None, None),
            };
            procs.mark_exited(proc_id, code, sig.clone());
            *exit.lock().unwrap() = Some((code, sig.clone()));
            let _ = ctl_tx.blocking_send(Ctl::Exited(code, sig));
        })
        .map_err(|e| RpcError::internal(e.to_string()))?;

    let out = ctx.out.clone();
    let kind = spec.kind.clone();
    let meta = spec.meta.clone();
    tokio::spawn(stream(
        id,
        kind,
        meta,
        (size.cols, size.rows),
        out,
        data_rx,
        ctl_rx,
    ));
    Ok(term)
}

fn read_loop(mut reader: Box<dyn Read + Send>, tx: mpsc::Sender<Vec<u8>>) {
    let mut buf = vec![0u8; READ_CHUNK];
    loop {
        match reader.read(&mut buf) {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                if tx.blocking_send(buf[..n].to_vec()).is_err() {
                    return;
                }
            }
        }
    }
}

struct Ring {
    buf: VecDeque<u8>,
    cap: usize,
    /// Bytes ever pushed; `buf` holds the last `buf.len()` of them.
    total: u64,
    /// `(absolute offset, cols, rows)`: the size from that offset on.
    sizes: VecDeque<(u64, u16, u16)>,
}

impl Ring {
    fn new(cap: usize, cols: u16, rows: u16) -> Self {
        Ring {
            buf: VecDeque::new(),
            cap,
            total: 0,
            sizes: VecDeque::from([(0, cols, rows)]),
        }
    }

    fn push(&mut self, data: &[u8]) {
        self.total += data.len() as u64;
        if data.len() >= self.cap {
            self.buf.clear();
            self.buf.extend(&data[data.len() - self.cap..]);
        } else {
            let over = (self.buf.len() + data.len()).saturating_sub(self.cap);
            self.buf.drain(..over);
            self.buf.extend(data);
        }
        // Keep one marker at or before the start of the buffer: it gives the
        // size the oldest bytes were produced at.
        let start = self.total - self.buf.len() as u64;
        while self.sizes.len() >= 2 && self.sizes[1].0 <= start {
            self.sizes.pop_front();
        }
    }

    fn resize(&mut self, cols: u16, rows: u16) {
        match self.sizes.back_mut() {
            Some(last) if last.0 == self.total => *last = (self.total, cols, rows),
            Some(&mut (_, c, r)) if (c, r) == (cols, rows) => {}
            _ => self.sizes.push_back((self.total, cols, rows)),
        }
        if self.sizes.len() > MAX_SIZES {
            self.sizes.pop_front();
        }
    }

    /// The buffer from index `from` on, with its sizes relative to it.
    fn from(&mut self, from: usize) -> Snapshot {
        let start = self.total - self.buf.len() as u64 + from as u64;
        let mut sizes: Vec<[u64; 3]> = Vec::new();
        for &(at, c, r) in &self.sizes {
            let rel = at.saturating_sub(start);
            if rel == 0 {
                sizes.clear();
            }
            sizes.push([rel, c.into(), r.into()]);
        }
        Snapshot {
            data: self.buf.make_contiguous()[from..].to_vec(),
            sizes,
        }
    }

    fn snapshot(&mut self) -> Snapshot {
        self.from(0)
    }

    /// The last `max` bytes, starting after a newline when one is near, so
    /// the snapshot rarely begins inside an escape sequence or a character.
    fn tail(&mut self, max: usize) -> Snapshot {
        let s = self.buf.make_contiguous();
        let mut start = s.len().saturating_sub(max);
        if start > 0 {
            let probe = &s[start..(start + 4096).min(s.len())];
            if let Some(nl) = probe.iter().position(|&b| b == b'\n') {
                start += nl + 1;
            }
        }
        self.from(start)
    }
}

async fn stream(
    id: u32,
    kind: String,
    meta: Value,
    (cols, rows): (u16, u16),
    out: crate::outbox::Outbox,
    mut data_rx: mpsc::Receiver<Vec<u8>>,
    mut ctl_rx: mpsc::Receiver<Ctl>,
) {
    let mut ring = Ring::new(RING_CAP, cols, rows);
    let mut unacked: u64 = 0;
    let mut lagged = false;
    let mut throttle_until: Option<Instant> = None;
    let mut data_open = true;

    loop {
        let throttled = throttle_until.is_some_and(|t| t > Instant::now());
        tokio::select! {
            biased;
            c = ctl_rx.recv() => match c {
                None => return,
                Some(Ctl::Ack(n)) => {
                    unacked = unacked.saturating_sub(n);
                    if lagged && unacked <= ACK_SLACK {
                        let snap = ring.tail(RESYNC_TAIL);
                        unacked += snap.data.len() as u64;
                        lagged = false;
                        out.event_with("term.resync", json!({"id": id, "sizes": snap.sizes}), snap.data).await;
                    }
                }
                Some(Ctl::Attach(tx)) => {
                    let snap = ring.snapshot();
                    unacked = snap.data.len() as u64;
                    lagged = false;
                    let _ = tx.send(snap);
                }
                // Output still queued in `data_rx` lands after this marker;
                // that queue is empty unless the terminal is being throttled.
                Some(Ctl::Resize(c, r)) => ring.resize(c, r),
                Some(Ctl::Exited(code, signal)) => {
                    // Flush output that was already read before reporting exit.
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    while let Ok(chunk) = data_rx.try_recv() {
                        on_output(id, &out, &mut ring, &mut unacked, &mut lagged, &mut throttle_until, chunk).await;
                    }
                    out.event("term.exit", json!({"id": id, "code": code, "signal": signal})).await;
                    if kind == "agent" {
                        out.event("agent.exited", json!({"terminal": id, "meta": meta, "code": code})).await;
                    }
                }
            },
            d = data_rx.recv(), if data_open && !throttled => match d {
                Some(mut chunk) => {
                    // Merge output that is already queued (never waits), so a
                    // flood becomes a few large frames instead of one per
                    // PTY read (~4 KiB each).
                    while chunk.len() < READ_CHUNK {
                        match data_rx.try_recv() {
                            Ok(more) => chunk.extend_from_slice(&more),
                            Err(_) => break,
                        }
                    }
                    on_output(id, &out, &mut ring, &mut unacked, &mut lagged, &mut throttle_until, chunk).await
                }
                None => data_open = false,
            },
            _ = tokio::time::sleep_until(throttle_until.unwrap_or_else(Instant::now)), if throttled => {}
        }
    }
}

async fn on_output(
    id: u32,
    out: &crate::outbox::Outbox,
    ring: &mut Ring,
    unacked: &mut u64,
    lagged: &mut bool,
    throttle_until: &mut Option<Instant>,
    chunk: Vec<u8>,
) {
    ring.push(&chunk);
    let n = chunk.len() as u64;
    if !*lagged && *unacked + n <= WINDOW {
        *unacked += n;
        out.event_with("term.data", json!({"id": id}), chunk).await;
    } else {
        *lagged = true;
        *throttle_until = Some(Instant::now() + Duration::from_micros(n * 1_000_000 / LAG_RATE));
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateParams {
    #[serde(default = "shell_kind")]
    kind: String,
    #[serde(default)]
    name: Option<String>,
    /// Working directory for shells, and for a run instead of the file's folder.
    #[serde(default)]
    cwd: Option<PathRef>,
    /// File to run for `kind: "run"`.
    #[serde(default)]
    file: Option<PathRef>,
    /// A run's configuration: arguments after the file, variables added to
    /// the environment, and the command that runs the file instead of the
    /// one its extension picks (`["python3.11", "-X", "dev"]`).
    #[serde(default)]
    args: Vec<String>,
    #[serde(default)]
    env: std::collections::BTreeMap<String, String>,
    #[serde(default)]
    interpreter: Vec<String>,
    /// Code to run for `kind: "snippet"` ("run selection").
    #[serde(default)]
    code: Option<String>,
    /// Extension that picks the interpreter for a snippet (`py`, `sh`, `js`, ...).
    #[serde(default)]
    lang: Option<String>,
    #[serde(default = "default_cols")]
    cols: u16,
    #[serde(default = "default_rows")]
    rows: u16,
}

fn shell_kind() -> String {
    "shell".into()
}
fn default_cols() -> u16 {
    100
}
fn default_rows() -> u16 {
    30
}

/// Resolve a `{root, path}` directory to an absolute path for a child cwd.
pub fn dir_path(ctx: &Ctx, r: &PathRef) -> RpcResult<PathBuf> {
    let root = ctx.root(&r.root)?;
    let res = resolve(
        root,
        &r.path,
        true,
        rustix::fs::OFlags::PATH | rustix::fs::OFlags::DIRECTORY,
    )?;
    res.file()?;
    Ok(root.abs(&res.rel))
}

const MAX_SNIPPET: usize = 1 << 20;
static SNIPPET_SEQ: AtomicU32 = AtomicU32::new(0);

/// Store a "run selection" snippet in the private data directory (never in
/// the workspace). Only the last few snippets are kept.
fn write_snippet(ctx: &Ctx, lang: &str, code: &str) -> RpcResult<PathBuf> {
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
    let dir = ctx.cfg.data_dir.join("snippets");
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(&dir)
        .map_err(RpcError::from)?;
    let n = SNIPPET_SEQ.fetch_add(1, Ordering::Relaxed) % 16;
    let path = dir.join(format!("selection-{n}.{lang}"));
    let _ = std::fs::remove_file(&path);
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .custom_flags(rustix::fs::OFlags::NOFOLLOW.bits() as i32)
        .open(&path)
        .map_err(RpcError::from)?;
    f.write_all(code.as_bytes()).map_err(RpcError::from)?;
    Ok(path)
}

const MAX_RUN_ARGS: usize = 256;
const MAX_RUN_ENV: usize = 64;
const MAX_RUN_TEXT: usize = 32 * 1024;

/// A run configuration is the user's own command line: it is bounded and
/// well formed, not restricted. A terminal runs anything already.
fn check_run_options(p: &CreateParams) -> RpcResult<()> {
    let configured = !(p.args.is_empty() && p.env.is_empty() && p.interpreter.is_empty());
    if configured && p.kind != "run" {
        return Err(RpcError::bad_request(
            "args, env and interpreter belong to a run",
        ));
    }
    let text_ok = |s: &String| s.len() <= MAX_RUN_TEXT && !s.contains('\0');
    if p.args.len() > MAX_RUN_ARGS || !p.args.iter().all(text_ok) {
        return Err(RpcError::bad_request("too many or too long run arguments"));
    }
    if p.interpreter.len() > 32
        || !p.interpreter.iter().all(text_ok)
        || p.interpreter.first().is_some_and(String::is_empty)
    {
        return Err(RpcError::bad_request("invalid interpreter command"));
    }
    let name_ok = |n: &String| {
        !n.is_empty()
            && n.len() <= 128
            && !n.as_bytes()[0].is_ascii_digit()
            && n.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
    };
    if p.env.len() > MAX_RUN_ENV || !p.env.iter().all(|(k, v)| name_ok(k) && text_ok(v)) {
        return Err(RpcError::bad_request(
            "environment variables need names of letters, digits and _, and at most 64 of them",
        ));
    }
    Ok(())
}

/// Command for "run current file": the configured interpreter, else the one
/// the file's extension picks.
fn run_argv(ctx: &Ctx, path: &Path, interpreter: &[String]) -> RpcResult<Vec<OsString>> {
    if !interpreter.is_empty() {
        let mut v: Vec<OsString> = interpreter.iter().map(OsString::from).collect();
        v.push(path.as_os_str().to_os_string());
        return Ok(v);
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let f = path.as_os_str().to_os_string();
    let v: Vec<OsString> = match ext.as_str() {
        "py" => vec![ctx.python().into(), "-u".into(), f],
        "sh" | "bash" => vec!["bash".into(), f],
        "js" | "mjs" | "cjs" => vec!["node".into(), f],
        "rb" => vec!["ruby".into(), f],
        "r" => vec!["Rscript".into(), f],
        "jl" => vec!["julia".into(), f],
        _ => {
            return Err(RpcError::new(
                codes::UNSUPPORTED,
                format!("don't know how to run .{ext} files"),
            )
            .hint("Set an interpreter in the file's run options, or run it from a terminal. Known: .py .sh .js .mjs .rb .r .jl"));
        }
    };
    Ok(v)
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value, _att: Vec<u8>) -> RpcResult<Reply> {
    match m {
        "term.create" => {
            ctx.require("terminal")?;
            let p: CreateParams = params(p)?;
            check_run_options(&p)?;
            let mut meta = json!({});
            let (argv, cwd, name) = match p.kind.as_str() {
                "shell" => {
                    let cwd = match &p.cwd {
                        Some(c) => dir_path(ctx, c)?,
                        None => ctx
                            .primary()
                            .map(|r| r.path.clone())
                            .unwrap_or_else(|| ctx.roots[0].path.clone()),
                    };
                    (Vec::new(), cwd, p.name.unwrap_or_else(|| "bash".into()))
                }
                "run" => {
                    let f = p
                        .file
                        .ok_or_else(|| RpcError::bad_request("run needs a file"))?;
                    let root = ctx.root(&f.root)?;
                    let res = resolve(root, &f.path, true, rustix::fs::OFlags::PATH)?;
                    res.file()?;
                    let abs = root.abs(&res.rel);
                    let cwd = match &p.cwd {
                        Some(c) => dir_path(ctx, c)?,
                        None => abs
                            .parent()
                            .map(Path::to_path_buf)
                            .unwrap_or_else(|| root.path.clone()),
                    };
                    let name = p.name.unwrap_or_else(|| format!("run: {}", res.rel));
                    // Which file this was, so that it can be run again.
                    meta = json!({"run": {"root": root.id, "path": res.rel}});
                    let mut argv = run_argv(ctx, &abs, &p.interpreter)?;
                    argv.extend(p.args.iter().map(OsString::from));
                    (argv, cwd, name)
                }
                "snippet" => {
                    let code = p.code.unwrap_or_default();
                    if code.len() > MAX_SNIPPET {
                        return Err(RpcError::new(
                            codes::TOO_LARGE,
                            "selection is larger than 1 MiB",
                        ));
                    }
                    let lang = p.lang.unwrap_or_else(|| "py".into());
                    if lang.is_empty()
                        || lang.len() > 8
                        || !lang.bytes().all(|b| b.is_ascii_alphanumeric())
                    {
                        return Err(RpcError::bad_request("invalid snippet language"));
                    }
                    let cwd = match &p.cwd {
                        Some(c) => dir_path(ctx, c)?,
                        None => ctx
                            .primary()
                            .map(|r| r.path.clone())
                            .unwrap_or_else(|| ctx.roots[0].path.clone()),
                    };
                    let file = write_snippet(ctx, &lang, &code)?;
                    let argv = run_argv(ctx, &file, &[])?;
                    (argv, cwd, p.name.unwrap_or_else(|| "run: selection".into()))
                }
                other => {
                    return Err(RpcError::bad_request(format!(
                        "unknown terminal kind {other:?}"
                    )));
                }
            };
            let kind = p.kind.clone();
            let ctx2 = ctx.clone();
            let term = tokio::task::spawn_blocking(move || {
                spawn(
                    &ctx2,
                    SpawnSpec {
                        kind,
                        name,
                        argv,
                        cwd,
                        env: p.env.into_iter().collect(),
                        meta,
                        cols: p.cols,
                        rows: p.rows,
                    },
                )
            })
            .await
            .map_err(|e| RpcError::internal(e.to_string()))??;
            Ok(term.info().into())
        }
        "term.list" => Ok(
            json!({"terminals": ctx.terms.list().iter().map(|t| t.info()).collect::<Vec<_>>()})
                .into(),
        ),
        "term.attach" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct P {
                id: u32,
            }
            let p: P = params(p)?;
            let t = ctx.terms.get(p.id)?;
            let (tx, rx) = oneshot::channel();
            t.ctl
                .send(Ctl::Attach(tx))
                .await
                .map_err(|_| RpcError::not_found("terminal stream ended"))?;
            let snap = rx
                .await
                .map_err(|_| RpcError::not_found("terminal stream ended"))?;
            // Ask full-screen programs to redraw for the reattached view.
            if let Some(pg) = t
                .master
                .lock()
                .unwrap()
                .process_group_leader()
                .and_then(Pid::from_raw)
            {
                let _ = rustix::process::kill_process_group(pg, Signal::WINCH);
            }
            let mut info = t.info();
            info["sizes"] = json!(snap.sizes);
            Ok(Reply::with(info, snap.data))
        }
        "term.resize" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct P {
                id: u32,
                cols: u16,
                rows: u16,
            }
            let p: P = params(p)?;
            let t = ctx.terms.get(p.id)?;
            let (cols, rows) = (p.cols.clamp(10, 1000), p.rows.clamp(2, 500));
            t.master
                .lock()
                .unwrap()
                .resize(PtySize {
                    rows,
                    cols,
                    pixel_width: 0,
                    pixel_height: 0,
                })
                .map_err(|e| RpcError::internal(e.to_string()))?;
            *t.size.lock().unwrap() = (cols, rows);
            let _ = t.ctl.send(Ctl::Resize(cols, rows)).await;
            Ok(json!({"id": p.id, "cols": cols, "rows": rows}).into())
        }
        "term.rename" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct P {
                id: u32,
                name: String,
            }
            let p: P = params(p)?;
            let name: String = p
                .name
                .chars()
                .filter(|c| !c.is_control())
                .take(64)
                .collect();
            *ctx.terms.get(p.id)?.name.lock().unwrap() = name;
            Ok(json!({}).into())
        }
        "term.close" => {
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct P {
                id: u32,
                #[serde(default)]
                confirm: bool,
            }
            let p: P = params(p)?;
            close(ctx, p.id, p.confirm).await
        }
        _ => Err(unknown(m)),
    }
}

/// Close a terminal: stop its session (escalating to SIGKILL) and forget it.
pub async fn close(ctx: &Arc<Ctx>, id: u32, confirm: bool) -> RpcResult<Reply> {
    let t = ctx.terms.get(id)?;
    if t.running() {
        if t.busy() && !confirm {
            return Err(
                RpcError::confirm("closing a terminal with a running program")
                    .details(json!({"busy": true})),
            );
        }
        let _ = ctx.procs.signal(t.proc_id, Action::Terminate);
        let procs = ctx.procs.clone();
        let proc_id = t.proc_id;
        let exit = t.exit.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            if exit.lock().unwrap().is_none() {
                let _ = procs.signal(proc_id, Action::Kill);
            }
        });
    }
    ctx.terms.remove(id);
    Ok(json!({"id": id, "closed": true}).into())
}

/// Fire-and-forget messages: keystrokes and flow-control acks.
pub fn note(ctx: &Arc<Ctx>, m: &str, p: Value, att: Vec<u8>) -> RpcResult<()> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct P {
        id: u32,
        #[serde(default)]
        data: Option<String>,
        #[serde(default)]
        bytes: u64,
    }
    let p: P = params(p)?;
    let t = ctx.terms.get(p.id)?;
    match m {
        "term.input" => {
            let data = match p.data {
                Some(s) => s.into_bytes(),
                None => att,
            };
            if data.is_empty() {
                return Ok(());
            }
            t.input.try_send(data).map_err(|_| {
                RpcError::new(
                    codes::BUSY,
                    "terminal is not reading input; keystrokes were dropped",
                )
            })
        }
        "term.ack" => {
            let _ = t.ctl.try_send(Ctl::Ack(p.bytes));
            Ok(())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshots_carry_the_sizes_their_bytes_were_produced_at() {
        let mut r = Ring::new(16, 80, 24);
        r.push(b"aaaa");
        r.resize(100, 30);
        r.resize(120, 40); // no output in between: replaces the marker
        r.push(b"bbbb");
        r.resize(120, 40); // unchanged size: no marker
        let s = r.snapshot();
        assert_eq!(s.data, b"aaaabbbb");
        assert_eq!(s.sizes, vec![[0, 80, 24], [4, 120, 40]]);

        // Once the oldest bytes fall out, the size they began at goes too,
        // but the size in effect at the new start is kept.
        r.push(b"cccccccccc"); // 18 bytes written, 16 kept: starts at "aa"
        r.push(b"dd"); // starts at "bbbb"
        let s = r.snapshot();
        assert_eq!(&s.data[..4], b"bbbb");
        assert_eq!(s.sizes, vec![[0, 120, 40]]);

        r.resize(60, 20);
        r.push(b"\nxyz");
        let s = r.tail(4);
        assert_eq!(s.data, b"xyz");
        assert_eq!(s.sizes, vec![[0, 60, 20]]);
    }
}
