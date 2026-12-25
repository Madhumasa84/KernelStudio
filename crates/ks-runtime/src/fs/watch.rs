//! Change notifications for directories the client has expanded.
//!
//! Uses inotify (via `notify`) with non-recursive watches, for changes only:
//! entries created, removed, renamed, written, closed after writing or given
//! new metadata. Reading a file or listing a folder is not reported. When the
//! kernel refuses more watches (`max_user_watches`) the directory falls back
//! to polling its metadata every few seconds; the poll set is bounded. Events
//! are coalesced for a short window and sent as one `fs.changed` event.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use notify::{Config, EventKindMask, RecommendedWatcher, RecursiveMode, Watcher as _};
use serde_json::json;

use super::confine::Root;
use crate::error::{RpcError, RpcResult};
use crate::lsp::Servers;
use crate::outbox::Outbox;

const MAX_WATCHED: usize = 512;
const MAX_POLLED: usize = 64;
const COALESCE: Duration = Duration::from_millis(150);
const POLL_EVERY: Duration = Duration::from_secs(3);

#[derive(Default)]
struct Pending {
    paths: HashSet<PathBuf>,
}

struct Shared {
    pending: Mutex<Pending>,
    wake: Condvar,
    stop: AtomicBool,
    /// (root id, canonical root path) for mapping events back to roots.
    roots: Mutex<Vec<(String, PathBuf)>>,
    polled: Mutex<HashMap<PathBuf, Option<(i64, i64, u64)>>>,
}

pub struct Watcher {
    shared: Arc<Shared>,
    inner: Mutex<Option<RecommendedWatcher>>,
    watched: Mutex<HashSet<PathBuf>>,
    started: AtomicBool,
    out: Outbox,
    lsp: Arc<Servers>,
}

impl Watcher {
    pub fn new(out: Outbox, lsp: Arc<Servers>) -> Self {
        Watcher {
            shared: Arc::new(Shared {
                pending: Mutex::new(Pending::default()),
                wake: Condvar::new(),
                stop: AtomicBool::new(false),
                roots: Mutex::new(Vec::new()),
                polled: Mutex::new(HashMap::new()),
            }),
            inner: Mutex::new(None),
            watched: Mutex::new(HashSet::new()),
            started: AtomicBool::new(false),
            out,
            lsp,
        }
    }

    fn start(&self, roots: &[Root]) {
        if self.started.swap(true, Ordering::SeqCst) {
            return;
        }
        *self.shared.roots.lock().unwrap() = roots
            .iter()
            .map(|r| (r.id.clone(), r.path.clone()))
            .collect();
        let shared = self.shared.clone();
        let handler = move |res: notify::Result<notify::Event>| {
            if let Ok(ev) = res {
                let mut p = shared.pending.lock().unwrap();
                p.paths.extend(ev.paths);
                shared.wake.notify_one();
            }
        };
        // Only what a writer does. The default also reports opens, and a
        // listing opens the folder: the client lists a changed folder again,
        // so it would never stop.
        let kinds = EventKindMask::CORE | EventKindMask::ACCESS_CLOSE;
        let config = Config::default().with_event_kinds(kinds);
        match RecommendedWatcher::new(handler, config) {
            Ok(w) => *self.inner.lock().unwrap() = Some(w),
            Err(e) => crate::server::log(&format!("inotify unavailable, polling only: {e}")),
        }
        let shared = self.shared.clone();
        let (out, lsp) = (self.out.clone(), self.lsp.clone());
        std::thread::Builder::new()
            .name("ks-watch-coalesce".into())
            .spawn(move || coalesce_loop(shared, out, lsp))
            .ok();
        let shared = self.shared.clone();
        std::thread::Builder::new()
            .name("ks-watch-poll".into())
            .spawn(move || poll_loop(shared))
            .ok();
    }

    pub fn watch(&self, roots: &[Root], root: &Root, rel: &str) -> RpcResult<()> {
        self.start(roots);
        let abs = root.abs(rel);
        let mut watched = self.watched.lock().unwrap();
        if watched.contains(&abs) || self.shared.polled.lock().unwrap().contains_key(&abs) {
            return Ok(());
        }
        if watched.len() >= MAX_WATCHED {
            return Err(RpcError::new(
                ks_protocol::codes::BUSY,
                "too many watched folders; collapse some",
            ));
        }
        let ok = match self.inner.lock().unwrap().as_mut() {
            Some(w) => w.watch(&abs, RecursiveMode::NonRecursive).is_ok(),
            None => false,
        };
        if ok {
            watched.insert(abs);
            return Ok(());
        }
        let mut polled = self.shared.polled.lock().unwrap();
        if polled.len() >= MAX_POLLED {
            return Err(RpcError::new(
                ks_protocol::codes::BUSY,
                "file watching limit reached; changes in this folder will appear after refresh",
            ));
        }
        let sig = dir_sig(&abs);
        polled.insert(abs, sig);
        Ok(())
    }

    pub fn unwatch(&self, abs: &Path) {
        if self.watched.lock().unwrap().remove(abs)
            && let Some(w) = self.inner.lock().unwrap().as_mut()
        {
            let _ = w.unwatch(abs);
        }
        self.shared.polled.lock().unwrap().remove(abs);
    }

    pub fn stop(&self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        self.shared.wake.notify_all();
        self.inner.lock().unwrap().take();
    }
}

fn dir_sig(p: &Path) -> Option<(i64, i64, u64)> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(p).ok().map(|m| {
        (
            m.mtime_nsec() + m.mtime() * 1_000_000_000,
            m.ctime(),
            m.ino(),
        )
    })
}

fn coalesce_loop(shared: Arc<Shared>, out: Outbox, lsp: Arc<Servers>) {
    loop {
        {
            let mut p = shared.pending.lock().unwrap();
            while p.paths.is_empty() && !shared.stop.load(Ordering::SeqCst) {
                p = shared.wake.wait(p).unwrap();
            }
        }
        if shared.stop.load(Ordering::SeqCst) {
            return;
        }
        std::thread::sleep(COALESCE);
        let paths: Vec<PathBuf> = shared.pending.lock().unwrap().paths.drain().collect();
        emit(&shared, &out, &lsp, paths);
    }
}

fn poll_loop(shared: Arc<Shared>) {
    while !shared.stop.load(Ordering::SeqCst) {
        std::thread::sleep(POLL_EVERY);
        let mut changed = Vec::new();
        for (p, sig) in shared.polled.lock().unwrap().iter_mut() {
            let now = dir_sig(p);
            if now != *sig {
                *sig = now;
                changed.push(p.clone());
            }
        }
        if !changed.is_empty() {
            let mut p = shared.pending.lock().unwrap();
            p.paths.extend(changed);
            shared.wake.notify_one();
        }
    }
}

fn emit(shared: &Shared, out: &Outbox, lsp: &Servers, paths: Vec<PathBuf>) {
    let roots = shared.roots.lock().unwrap();
    let mut changes = HashSet::new();
    for p in paths {
        for (id, rp) in roots.iter() {
            if let Ok(rel) = p.strip_prefix(rp) {
                let rel = rel.to_string_lossy().into_owned();
                let parent = rel
                    .rsplit_once('/')
                    .map(|(d, _)| d.to_string())
                    .unwrap_or_default();
                changes.insert((id.clone(), rel));
                changes.insert((id.clone(), parent));
                break;
            }
        }
    }
    if changes.is_empty() {
        return;
    }
    lsp.files_changed(changes.iter().map(|(r, p)| (r.as_str(), p.as_str())));
    let list: Vec<_> = changes
        .into_iter()
        .take(1000)
        .map(|(root, path)| json!({"root": root, "path": path}))
        .collect();
    out.event_blocking("fs.changed", json!({ "changes": list }));
}
