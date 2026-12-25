//! Workspace export and restore.
//!
//! Export is manifest-based, never "zip the home directory":
//!
//! 1. `workspace.plan` walks one workspace folder and classifies every file:
//!    `include` (default on), `optional` (large files, checkpoints and
//!    archives: off until the user selects them), `secret` (content looks
//!    like a credential: off, and exported only if the user acknowledges
//!    that exact file), `blocked` (credential stores, keys, shell
//!    histories, agent sign-in files, `.git`: never exported) and `skip`
//!    (caches, virtualenvs, node_modules).
//! 2. The user reviews the plan and `workspace.export` receives the exact
//!    file list. Every path is classified and scanned again while it is
//!    streamed into the archive, so a stale or hand-written list cannot
//!    smuggle a blocked file in.
//!
//! Restore validates the archive before writing anything: entry names,
//! symlinks, entry count, declared sizes, compression ratio, free space and
//! per-file SHA-256 from the manifest. Existing files are never overwritten
//! unless the user confirms. Name and content scanning cannot prove that
//! arbitrary source files are free of hard-coded secrets; see SECURITY.md.

use std::collections::{BTreeMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use globset::{Glob, GlobSet, GlobSetBuilder};
use ks_protocol::codes;
use regex::bytes::RegexSet;
use rusqlite::Connection;
use rustix::fs::OFlags;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zip::write::SimpleFileOptions;

use crate::error::{RpcError, RpcResult};
use crate::experiments::{self, SCHEMA, SCHEMA_VERSION};
use crate::fs::confine::{Root, components, file_kind, lstat_exact, resolve};
use crate::fs::{AtomicFile, is_binary, open_regular};
use crate::proc::now_ms;
use crate::server::{Ctx, PathRef, RUNTIME_VERSION, Reply, params, unknown};
use crate::{jobs, settings, util};

pub const MANIFEST: &str = "kernelstudio-manifest.json";
const FORMAT: &str = "kernelstudio-workspace";
const FORMAT_VERSION: u64 = 1;
const FILES_PREFIX: &str = "files/";
const EXP_ENTRY: &str = "kernelstudio/experiments.db";
const SETTINGS_ENTRY: &str = "kernelstudio/settings.json";
const FREEZE_ENTRY: &str = "kernelstudio/pip-freeze.txt";

const MAX_PLAN_FILES: usize = 100_000;
const LARGE_FILE: u64 = 100 << 20;
const SCAN_BYTES: u64 = 1 << 20;
const SCAN_BUDGET_FILES: usize = 20_000;
const MAX_ENTRIES: usize = 200_000;
const MAX_TOTAL: u64 = 50 << 30;
const MAX_RATIO: u64 = 1000;
const MAX_MANIFEST: u64 = 64 << 20;

/// Directories and files that hold credentials or private history.
const BLOCKED_DIRS: &[(&str, &str)] = &[
    (
        ".git",
        "Git metadata can hold credentials in remote URLs; push to a Git remote to keep history",
    ),
    (".ssh", "SSH keys"),
    (".gnupg", "GPG keys"),
    (".aws", "cloud credentials"),
    (".azure", "cloud credentials"),
    (".kaggle", "Kaggle API credentials"),
    (".claude", "Claude Code sign-in and session data"),
    (".codex", "Codex CLI sign-in and session data"),
    (".gemini", "Gemini CLI sign-in data"),
    (".huggingface", "Hugging Face token"),
    (".docker", "Docker credentials"),
    (
        ".kernelstudio",
        "KernelStudio runtime data (experiments and settings are exported separately)",
    ),
];
const BLOCKED_FILES: &[(&str, &str)] = &[
    (".env", "environment secrets"),
    (".env.*", "environment secrets"),
    ("*.pem", "private key or certificate"),
    ("*.key", "private key"),
    ("*.p12", "key store"),
    ("*.pfx", "key store"),
    ("*.keystore", "key store"),
    ("*.jks", "key store"),
    ("id_rsa*", "SSH key"),
    ("id_dsa*", "SSH key"),
    ("id_ecdsa*", "SSH key"),
    ("id_ed25519*", "SSH key"),
    (".netrc", "login credentials"),
    ("_netrc", "login credentials"),
    (".git-credentials", "Git credentials"),
    (".npmrc", "may contain registry tokens"),
    (".pypirc", "package index credentials"),
    (".pgpass", "database credentials"),
    ("kaggle.json", "Kaggle API credentials"),
    (".claude.json", "Claude Code account data"),
    ("credentials.json", "credentials"),
    ("secrets.toml", "secrets"),
    ("secrets.json", "secrets"),
    ("secrets.yaml", "secrets"),
    ("secrets.yml", "secrets"),
    (".bash_history", "terminal history"),
    (".zsh_history", "terminal history"),
    (".python_history", "terminal history"),
    (".node_repl_history", "terminal history"),
    (".lesshst", "terminal history"),
    ("*.ks-transcript", "terminal transcript"),
];
/// Example environment files that are safe to share.
const ENV_EXAMPLES: &[&str] = &[".env.example", ".env.sample", ".env.template", ".env.dist"];
const SKIP_DIRS: &[(&str, &str)] = &[
    (
        "node_modules",
        "installed packages (reinstall from package.json)",
    ),
    ("__pycache__", "Python bytecode cache"),
    (".ipynb_checkpoints", "notebook autosaves"),
    (".venv", "virtual environment (recreate from requirements)"),
    ("venv", "virtual environment (recreate from requirements)"),
    (".mypy_cache", "cache"),
    (".pytest_cache", "cache"),
    (".ruff_cache", "cache"),
    (".tox", "cache"),
    (".cache", "cache"),
    (
        ".ks-worktrees",
        "agent worktrees: commit and push their branches instead",
    ),
    ("target", "build output"),
];
const OPTIONAL_EXT: &[(&str, &str)] = &[
    ("pt", "model checkpoint"),
    ("pth", "model checkpoint"),
    ("ckpt", "model checkpoint"),
    ("safetensors", "model weights"),
    ("bin", "binary weights"),
    ("onnx", "model weights"),
    ("h5", "model weights"),
    ("hdf5", "model weights"),
    ("gguf", "model weights"),
    ("tflite", "model weights"),
    ("zip", "archive"),
    ("tar", "archive"),
    ("gz", "archive"),
    ("tgz", "archive"),
    ("7z", "archive"),
];
const DEPENDENCY_FILES: &[&str] = &[
    "requirements.txt",
    "requirements-dev.txt",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "environment.yml",
    "environment.yaml",
    "Pipfile",
    "Pipfile.lock",
    "poetry.lock",
    "uv.lock",
    "package.json",
    "package-lock.json",
    "pnpm-lock.yaml",
    "yarn.lock",
    "Cargo.toml",
    "Cargo.lock",
    "go.mod",
    "go.sum",
];
/// Credential shapes looked for in file content.
const SECRET_PATTERNS: &[&str] = &[
    r"-----BEGIN (RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY",
    r"sk-ant-[A-Za-z0-9_\-]{20,}",
    r"\bsk-(proj-)?[A-Za-z0-9_\-]{32,}",
    r"\bgh[pousr]_[A-Za-z0-9]{36,}",
    r"\bgithub_pat_[A-Za-z0-9_]{40,}",
    r"\bhf_[A-Za-z0-9]{30,}",
    r"\bAKIA[0-9A-Z]{16}\b",
    r"\bAIza[0-9A-Za-z_\-]{35}",
    r"\bxox[baprs]-[A-Za-z0-9\-]{10,}",
    r"\bglpat-[A-Za-z0-9_\-]{20,}",
    r#"(?i)"?(kaggle_key|api_key|apikey|secret_key|access_token|auth_token)"?\s*[:=]\s*["']?[A-Za-z0-9_\-]{24,}"#,
];

struct Rules {
    blocked_files: GlobSet,
    secrets: RegexSet,
}

fn rules() -> &'static Rules {
    static R: std::sync::OnceLock<Rules> = std::sync::OnceLock::new();
    R.get_or_init(|| {
        let mut b = GlobSetBuilder::new();
        for (g, _) in BLOCKED_FILES {
            b.add(Glob::new(g).expect("valid glob"));
        }
        Rules {
            blocked_files: b.build().expect("globset"),
            secrets: RegexSet::new(SECRET_PATTERNS).expect("regex"),
        }
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Status {
    Include,
    Optional,
    Secret,
    Blocked,
    Skip,
}

impl Status {
    fn as_str(self) -> &'static str {
        match self {
            Status::Include => "include",
            Status::Optional => "optional",
            Status::Secret => "secret",
            Status::Blocked => "blocked",
            Status::Skip => "skip",
        }
    }
}

/// Classify a directory name.
fn classify_dir(name: &str) -> Option<(Status, &'static str)> {
    BLOCKED_DIRS
        .iter()
        .find(|(n, _)| *n == name)
        .map(|(_, r)| (Status::Blocked, *r))
        .or_else(|| {
            SKIP_DIRS
                .iter()
                .find(|(n, _)| *n == name)
                .map(|(_, r)| (Status::Skip, *r))
        })
}

/// Classify a file by its relative path and size (not content).
pub fn classify_path(rel: &str, size: u64) -> (Status, &'static str) {
    let parts: Vec<&str> = rel.split('/').collect();
    let (name, dirs) = parts.split_last().unwrap_or((&"", &[]));
    for d in dirs {
        if let Some(c) = classify_dir(d) {
            return c;
        }
    }
    // `.config/gh` and opencode's auth store are nested.
    if rel.contains(".config/gh/") || rel.contains(".local/share/opencode/") {
        return (Status::Blocked, "CLI sign-in data");
    }
    let r = rules();
    if !ENV_EXAMPLES.contains(name) {
        let m = r.blocked_files.matches(name);
        if let Some(i) = m.first() {
            return (Status::Blocked, BLOCKED_FILES[*i].1);
        }
    }
    if let Some((_, ext)) = name.rsplit_once('.') {
        let ext = ext.to_ascii_lowercase();
        if let Some((_, reason)) = OPTIONAL_EXT.iter().find(|(e, _)| *e == ext) {
            return (Status::Optional, reason);
        }
    }
    if size > LARGE_FILE {
        return (Status::Optional, "large file");
    }
    (Status::Include, "")
}

/// True if the first bytes of a text file look like a credential.
pub fn looks_secret(head: &[u8]) -> bool {
    !is_binary(head) && rules().secrets.is_match(head)
}

fn read_head(f: &mut std::fs::File) -> std::io::Result<Vec<u8>> {
    let mut v = Vec::new();
    f.take(SCAN_BYTES).read_to_end(&mut v)?;
    Ok(v)
}

fn join(base: &str, rel: &str) -> String {
    if base.is_empty() {
        rel.to_string()
    } else {
        format!("{base}/{rel}")
    }
}

/// Open a regular file without following symlinks anywhere in the path.
fn open_nofollow(root: &Root, rel: &str) -> RpcResult<(std::fs::File, rustix::fs::Stat)> {
    let res = resolve(
        root,
        rel,
        false,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOCTTY,
    )?;
    let fd = res.file()?.try_clone()?;
    let st = rustix::fs::fstat(&fd)?;
    if file_kind(&st) != "file" {
        return Err(RpcError::bad_request(format!(
            "{rel} is not a regular file"
        )));
    }
    Ok((std::fs::File::from(fd), st))
}

// ---------------------------------------------------------------- plan

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PlanParams {
    root: String,
    #[serde(default)]
    path: String,
    /// Destination archive, excluded from the plan if it already exists.
    #[serde(default)]
    dest: Option<PathRef>,
}

fn plan(ctx: &Ctx, p: PlanParams) -> RpcResult<Value> {
    let root = ctx.root(&p.root)?;
    let base = resolve(root, &p.path, false, OFlags::PATH | OFlags::DIRECTORY)?;
    base.file()?;
    let base_rel = base.rel.clone();
    let base_abs = root.abs(&base_rel);
    let dest_abs = p
        .dest
        .as_ref()
        .and_then(|d| ctx.root(&d.root).ok().map(|r| r.abs(&d.path)));

    let mut files = Vec::new();
    let mut skipped_dirs = Vec::new();
    let mut truncated = false;
    let mut scanned = 0usize;
    let mut totals: BTreeMap<&str, (u64, u64)> = BTreeMap::new();
    let walker = ignore::WalkBuilder::new(&base_abs)
        .standard_filters(false)
        .follow_links(false)
        .sort_by_file_name(|a, b| a.cmp(b))
        .build();
    let mut skip_prefixes: Vec<PathBuf> = Vec::new();
    for e in walker {
        let Ok(e) = e else { continue };
        let path = e.path();
        if path == base_abs || skip_prefixes.iter().any(|s| path.starts_with(s)) {
            continue;
        }
        let Some(rel) = path
            .strip_prefix(&base_abs)
            .ok()
            .and_then(|r| r.to_str())
            .map(str::to_string)
        else {
            continue; // non-UTF-8 names are not exported
        };
        // The walk goes by name, so an entry is a candidate: what it is and
        // how large comes from the confined resolver, or it is left out.
        let Some(meta) = lstat_exact(root, &join(&base_rel, &rel)) else {
            continue;
        };
        let kind = file_kind(&meta);
        if kind == "dir" {
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if let Some((st, reason)) = classify_dir(name) {
                skipped_dirs.push(json!({"path": rel, "status": st.as_str(), "reason": reason}));
                skip_prefixes.push(path.to_path_buf());
            }
            continue;
        }
        if Some(path) == dest_abs.as_deref() {
            continue;
        }
        if files.len() >= MAX_PLAN_FILES {
            truncated = true;
            break;
        }
        if kind == "symlink" {
            files
                .push(json!({"path": rel, "size": 0, "status": "skip", "reason": "symbolic link"}));
            continue;
        }
        if kind != "file" {
            continue;
        }
        let size = meta.st_size as u64;
        let (mut status, mut reason) = classify_path(&rel, size);
        let mut scan = None;
        if status == Status::Include {
            if scanned < SCAN_BUDGET_FILES {
                scanned += 1;
                if let Ok((mut f, _)) = open_nofollow(root, &join(&base_rel, &rel))
                    && read_head(&mut f).map(|h| looks_secret(&h)).unwrap_or(false)
                {
                    status = Status::Secret;
                    reason = "content looks like an API key, token or private key";
                }
                scan = Some(true);
            } else {
                scan = Some(false);
            }
        }
        let t = totals.entry(status.as_str()).or_default();
        t.0 += 1;
        t.1 += size;
        files.push(json!({"path": rel, "size": size, "status": status.as_str(), "reason": reason, "scanned": scan}));
    }
    let deps: Vec<&str> = DEPENDENCY_FILES
        .iter()
        .copied()
        .filter(|f| open_regular(root, &join(&base_rel, f)).is_ok())
        .collect();
    let exp = experiments::open(ctx).ok().flatten().and_then(|c| {
        c.query_row("SELECT COUNT(*) FROM runs", [], |r| r.get::<_, i64>(0))
            .ok()
    });
    let totals: serde_json::Map<String, Value> = totals
        .into_iter()
        .map(|(k, (n, b))| (k.to_string(), json!({"files": n, "bytes": b})))
        .collect();
    Ok(json!({
        "root": root.id, "path": base_rel, "files": files, "skipped_dirs": skipped_dirs, "totals": totals,
        "truncated": truncated, "dependencies": deps,
        "experiments": {"available": exp.is_some(), "runs": exp},
        "settings": settings::path(ctx).exists(),
        "notice": "Files are checked by name and by scanning their first 1 MiB for credential patterns. This cannot guarantee that source files contain no hard-coded secrets: review the list before exporting.",
    }))
}

// ---------------------------------------------------------------- export

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ExportParams {
    root: String,
    #[serde(default)]
    path: String,
    dest: PathRef,
    files: Vec<String>,
    #[serde(default)]
    allow_flagged: Vec<String>,
    #[serde(default)]
    experiments: bool,
    #[serde(default)]
    settings: bool,
    #[serde(default = "yes")]
    pip_freeze: bool,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    confirm: bool,
}

fn yes() -> bool {
    true
}

fn options() -> SimpleFileOptions {
    SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .large_file(true)
}

struct Progress<'a> {
    ctx: &'a Ctx,
    op: &'static str,
    total_files: usize,
    total_bytes: u64,
    files: usize,
    bytes: u64,
    last: Instant,
}

impl Progress<'_> {
    fn tick(&mut self, bytes: u64) {
        self.files += 1;
        self.bytes += bytes;
        if self.last.elapsed() >= Duration::from_millis(300) {
            self.last = Instant::now();
            self.ctx.out.try_event(
                "workspace.progress",
                json!({"op": self.op, "files": self.files, "total_files": self.total_files, "bytes": self.bytes, "total_bytes": self.total_bytes}),
            );
        }
    }
}

/// Copy `r` into `w`, hashing, refusing more than `limit` bytes.
fn copy_hashed(r: &mut dyn Read, w: &mut dyn Write, limit: u64) -> RpcResult<(u64, String)> {
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    let mut n = 0u64;
    loop {
        let k = r.read(&mut buf)?;
        if k == 0 {
            break;
        }
        n += k as u64;
        if n > limit {
            return Err(RpcError::new(
                codes::TOO_LARGE,
                "entry is larger than declared",
            ));
        }
        h.update(&buf[..k]);
        w.write_all(&buf[..k])?;
    }
    Ok((n, hex(&h.finalize())))
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn dataset_refs(ctx: &Ctx) -> Vec<Value> {
    let mut v = Vec::new();
    for r in ctx.roots.iter().filter(|r| !r.writable) {
        if let Ok(rd) = std::fs::read_dir(&r.path) {
            let mut names: Vec<String> = rd
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .collect();
            names.sort();
            for n in names.into_iter().take(500) {
                v.push(json!({"root": r.id, "label": r.label, "path": r.path.join(&n), "name": n}));
            }
        }
    }
    v
}

fn export(ctx: &Ctx, p: ExportParams, freeze: Option<String>) -> RpcResult<Value> {
    ctx.require("workspace")?;
    let root = ctx.root(&p.root)?;
    let base = resolve(root, &p.path, false, OFlags::PATH | OFlags::DIRECTORY)?;
    base.file()?;
    let dest_root = ctx.root(&p.dest.root)?;
    dest_root.check_writable()?;
    if !p.dest.path.to_ascii_lowercase().ends_with(".zip") {
        return Err(RpcError::bad_request("the archive name must end in .zip"));
    }
    if p.overwrite && !p.confirm {
        return Err(RpcError::confirm("overwriting an existing archive"));
    }
    if p.files.len() > MAX_PLAN_FILES {
        return Err(RpcError::bad_request("too many files"));
    }
    let allow: HashSet<&str> = p.allow_flagged.iter().map(String::as_str).collect();
    let mut seen = HashSet::new();
    let mut out = AtomicFile::create(dest_root, &p.dest.path, true)?;
    let dest_abs = dest_root.abs(&p.dest.path);
    let mut zip = zip::ZipWriter::new(&mut out.file);
    let mut entries = Vec::new();
    let mut skipped = Vec::new();
    let mut prog = Progress {
        ctx,
        op: "export",
        total_files: p.files.len(),
        total_bytes: 0,
        files: 0,
        bytes: 0,
        last: Instant::now(),
    };
    for rel in &p.files {
        components(rel)?;
        if !seen.insert(rel.as_str()) {
            continue;
        }
        let full = join(&base.rel, rel);
        if root.abs(&full) == dest_abs {
            continue;
        }
        let (mut f, st) = match open_nofollow(root, &full) {
            Ok(x) => x,
            Err(e) => {
                skipped.push(json!({"path": rel, "reason": e.message}));
                continue;
            }
        };
        let size = st.st_size as u64;
        let (status, reason) = classify_path(rel, size);
        if matches!(status, Status::Blocked | Status::Skip) {
            skipped.push(json!({"path": rel, "reason": reason}));
            continue;
        }
        let head = read_head(&mut f)?;
        if looks_secret(&head) && !allow.contains(rel.as_str()) {
            skipped.push(json!({"path": rel, "reason": "content looks like a credential and was not acknowledged"}));
            continue;
        }
        let mode = st.st_mode & 0o755;
        zip.start_file(
            format!("{FILES_PREFIX}{rel}"),
            options().unix_permissions(mode),
        )
        .map_err(|e| RpcError::internal(e.to_string()))?;
        let mut chained = std::io::Cursor::new(head).chain(f);
        let (n, sha) = copy_hashed(&mut chained, &mut zip, u64::MAX)?;
        entries.push(json!({"path": rel, "size": n, "sha256": sha, "mode": mode}));
        prog.tick(n);
    }
    let mut included = json!({});
    if p.experiments
        && let Some(c) = experiments::open(ctx)?
    {
        // Each concurrent snapshot owns a private directory, including SQLite sidecars.
        let dir = tempfile::tempdir_in(&ctx.cfg.data_dir)?;
        let tmp = dir.path().join("experiments.db");
        c.execute("VACUUM INTO ?1", [tmp.to_string_lossy()])?;
        zip.start_file(EXP_ENTRY, options())
            .map_err(|e| RpcError::internal(e.to_string()))?;
        let (n, sha) = copy_hashed(&mut std::fs::File::open(tmp)?, &mut zip, u64::MAX)?;
        included["experiments"] = json!({"entry": EXP_ENTRY, "size": n, "sha256": sha});
    }
    if p.settings {
        let s = serde_json::to_vec_pretty(&settings::load(ctx))?;
        zip.start_file(SETTINGS_ENTRY, options())
            .map_err(|e| RpcError::internal(e.to_string()))?;
        zip.write_all(&s)?;
        included["settings"] = json!({"entry": SETTINGS_ENTRY});
    }
    if let Some(f) = &freeze {
        zip.start_file(FREEZE_ENTRY, options())
            .map_err(|e| RpcError::internal(e.to_string()))?;
        zip.write_all(f.as_bytes())?;
        included["pip_freeze"] = json!({"entry": FREEZE_ENTRY});
    }
    let base_abs = root.abs(&base.rel);
    let deps: Vec<&str> = DEPENDENCY_FILES
        .iter()
        .copied()
        .filter(|f| entries.iter().any(|e| e["path"] == *f))
        .collect();
    let manifest = json!({
        "format": FORMAT, "version": FORMAT_VERSION, "created_ms": now_ms(),
        "created_by": format!("kernelstudio-runtime {RUNTIME_VERSION}"),
        "source": {"root": root.id, "label": root.label, "path": base.rel, "abs": base_abs},
        "provider": ctx.cfg.provider.get("name").cloned().unwrap_or(Value::Null),
        "files": entries, "included": included, "dependencies": deps,
        "references": {"datasets": dataset_refs(ctx), "experiments": experiments::references(ctx)},
        "not_included": [
            "Credentials, SSH keys, agent sign-in files, environment secret files, Git credentials and terminal history.",
            "Live GPU memory, running processes and terminal sessions cannot be saved or restored.",
            "Attached datasets and downloaded models are recorded as references, not copied."
        ],
    });
    zip.start_file(MANIFEST, options())
        .map_err(|e| RpcError::internal(e.to_string()))?;
    zip.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
    zip.finish()
        .map_err(|e| RpcError::internal(e.to_string()))?;
    let w = out.commit(p.overwrite)?;
    Ok(
        json!({"path": w.rel, "root": p.dest.root, "size": w.size, "files": manifest["files"].as_array().map(Vec::len),
              "skipped": skipped, "included": manifest["included"]}),
    )
}

// ---------------------------------------------------------------- restore

struct Checked {
    manifest: Value,
    /// archive index of each manifest file, by path
    index: BTreeMap<String, (usize, u64, String)>,
    extra: BTreeMap<&'static str, usize>,
    total: u64,
}

fn check_archive(f: std::fs::File) -> RpcResult<(zip::ZipArchive<std::fs::File>, Checked)> {
    let bad = |m: String| RpcError::bad_request(format!("unsafe or invalid archive: {m}"));
    let mut z = zip::ZipArchive::new(f).map_err(|e| bad(e.to_string()))?;
    if z.len() > MAX_ENTRIES {
        return Err(bad(format!("{} entries (limit {MAX_ENTRIES})", z.len())));
    }
    let mut names: BTreeMap<String, usize> = BTreeMap::new();
    let mut total = 0u64;
    for i in 0..z.len() {
        let e = z.by_index_raw(i).map_err(|e| bad(e.to_string()))?;
        let name = e.name().map_err(|e| bad(e.to_string()))?.to_string();
        if e.is_dir() {
            continue;
        }
        if e.is_symlink() {
            return Err(bad(format!("{name} is a symbolic link")));
        }
        if name.contains('\\') || name.starts_with('/') {
            return Err(bad(format!("{name:?} is not a relative path")));
        }
        let allowed = name == MANIFEST
            || name == EXP_ENTRY
            || name == SETTINGS_ENTRY
            || name == FREEZE_ENTRY
            || name
                .strip_prefix(FILES_PREFIX)
                .is_some_and(|r| components(r).is_ok());
        if !allowed {
            return Err(bad(format!("unexpected entry {name:?}")));
        }
        let (size, csize) = (e.size(), e.compressed_size());
        if size > (1 << 20) && csize.saturating_mul(MAX_RATIO) < size {
            return Err(bad(format!("{name} has a suspicious compression ratio")));
        }
        total = total.saturating_add(size);
        if names.insert(name.clone(), i).is_some() {
            return Err(bad(format!("duplicate entry {name}")));
        }
    }
    if total > MAX_TOTAL {
        return Err(bad(format!("expands to {total} bytes (limit {MAX_TOTAL})")));
    }
    let mi = *names.get(MANIFEST).ok_or_else(|| {
        bad("no kernelstudio manifest; only archives made by KernelStudio can be restored".into())
    })?;
    let mut raw = Vec::new();
    z.by_index(mi)
        .map_err(|e| bad(e.to_string()))?
        .take(MAX_MANIFEST + 1)
        .read_to_end(&mut raw)?;
    if raw.len() as u64 > MAX_MANIFEST {
        return Err(bad("manifest is too large".into()));
    }
    let manifest: Value =
        serde_json::from_slice(&raw).map_err(|e| bad(format!("manifest: {e}")))?;
    if manifest["format"] != FORMAT {
        return Err(bad("not a KernelStudio workspace archive".into()));
    }
    if manifest["version"]
        .as_u64()
        .is_none_or(|v| v > FORMAT_VERSION)
    {
        return Err(RpcError::new(
            codes::UNSUPPORTED,
            "archive was made by a newer KernelStudio",
        )
        .hint("Upgrade kernelstudio."));
    }
    let mut index = BTreeMap::new();
    for f in manifest["files"]
        .as_array()
        .ok_or_else(|| bad("manifest has no file list".into()))?
    {
        let (Some(path), Some(sha)) = (f["path"].as_str(), f["sha256"].as_str()) else {
            return Err(bad("manifest entry without path or hash".into()));
        };
        components(path).map_err(|_| bad(format!("manifest path {path:?}")))?;
        let Some(&i) = names.get(&format!("{FILES_PREFIX}{path}")) else {
            return Err(bad(format!("{path} is listed but missing")));
        };
        let size = z.by_index_raw(i).map_err(|e| bad(e.to_string()))?.size();
        index.insert(path.to_string(), (i, size, sha.to_string()));
    }
    let mut extra = BTreeMap::new();
    for (k, n) in [
        ("experiments", EXP_ENTRY),
        ("settings", SETTINGS_ENTRY),
        ("pip_freeze", FREEZE_ENTRY),
    ] {
        if let Some(&i) = names.get(n) {
            extra.insert(k, i);
        }
    }
    Ok((
        z,
        Checked {
            manifest,
            index,
            extra,
            total,
        },
    ))
}

fn sha_of(root: &Root, rel: &str) -> Option<String> {
    let (mut f, _) = open_nofollow(root, rel).ok()?;
    copy_hashed(&mut f, &mut std::io::sink(), u64::MAX)
        .ok()
        .map(|(_, s)| s)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RestoreParams {
    archive: PathRef,
    dest: PathRef,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    experiments: bool,
    #[serde(default)]
    settings: bool,
    #[serde(default)]
    confirm: bool,
}

/// Compare the archive's files with the destination.
fn compare(root: &Root, dest_rel: &str, c: &Checked) -> Vec<Value> {
    c.index
        .iter()
        .map(|(path, (_, size, sha))| {
            let full = join(dest_rel, path);
            let state = match resolve(root, &full, false, OFlags::PATH) {
                Ok(r) if r.exists() => match r.file.as_ref().map(rustix::fs::fstat) {
                    Some(Ok(st)) if file_kind(&st) == "file" => {
                        if st.st_size as u64 == *size && sha_of(root, &full).as_deref() == Some(sha)
                        {
                            "same"
                        } else {
                            "differs"
                        }
                    }
                    _ => "blocked",
                },
                Ok(_) => "new",
                Err(e) if e.code == codes::NOT_FOUND => "new",
                Err(_) => "blocked",
            };
            json!({"path": path, "size": size, "state": state})
        })
        .collect()
}

fn restore_plan(ctx: &Ctx, p: RestoreParams) -> RpcResult<Value> {
    let ar = ctx.root(&p.archive.root)?;
    let (_, f, _) = crate::fs::open_regular(ar, &p.archive.path)?;
    let (_, c) = check_archive(f)?;
    let dest = ctx.root(&p.dest.root)?;
    let d = resolve(dest, &p.dest.path, false, OFlags::PATH)?;
    let files = compare(dest, &d.rel, &c);
    let free = jobs::free_space(&dest.abs(&d.rel));
    Ok(json!({
        "manifest": {"created_ms": c.manifest["created_ms"], "created_by": c.manifest["created_by"], "source": c.manifest["source"],
                     "provider": c.manifest["provider"], "dependencies": c.manifest["dependencies"],
                     "references": c.manifest["references"], "not_included": c.manifest["not_included"]},
        "files": files, "total_bytes": c.total, "free_bytes": free,
        "includes": {"experiments": c.extra.contains_key("experiments"), "settings": c.extra.contains_key("settings"),
                     "pip_freeze": c.extra.contains_key("pip_freeze")},
    }))
}

/// Merge runs from an exported experiments database into the local one.
/// The imported file is untrusted: defensive mode, no trusted schema,
/// explicit columns and type checks.
pub fn merge_experiments(ctx: &Ctx, src: &Path) -> RpcResult<usize> {
    let c = Connection::open(experiments::db_path(ctx))?;
    c.busy_timeout(Duration::from_secs(10))?;
    c.set_db_config(rusqlite::config::DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
    c.pragma_update(None, "trusted_schema", "OFF")?;
    let _: String = c.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    let v: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if v == 0 {
        c.execute_batch(SCHEMA)?;
    } else if v > SCHEMA_VERSION {
        return Err(RpcError::new(
            codes::UNSUPPORTED,
            "local experiment database is newer than this runtime",
        ));
    }
    c.execute("ATTACH DATABASE ?1 AS src", [src.to_string_lossy()])?;
    let res = (|| -> RpcResult<usize> {
        let sv: i64 = c.query_row("PRAGMA src.user_version", [], |r| r.get(0))?;
        if !(1..=SCHEMA_VERSION).contains(&sv) {
            return Err(RpcError::bad_request(format!(
                "archived experiment database has unsupported schema v{sv}"
            )));
        }
        let ok: String = c.query_row("PRAGMA src.quick_check", [], |r| r.get(0))?;
        if ok != "ok" {
            return Err(RpcError::bad_request(
                "archived experiment database is corrupt",
            ));
        }
        let tx = c.unchecked_transaction()?;
        tx.execute_batch(
            "INSERT OR IGNORE INTO main.experiments(name, created_at)
                 SELECT CAST(name AS TEXT), CAST(created_at AS REAL) FROM src.experiments;
             CREATE TEMP TABLE ks_new_runs AS
                 SELECT CAST(id AS TEXT) AS id FROM src.runs WHERE CAST(id AS TEXT) NOT IN (SELECT id FROM main.runs);
             INSERT INTO main.runs(id, experiment_id, name, status, started_at, finished_at, params, env, git, tags, pid, heartbeat)
                 SELECT CAST(r.id AS TEXT), (SELECT m.id FROM main.experiments m WHERE m.name = CAST(e.name AS TEXT)),
                        CAST(r.name AS TEXT),
                        CASE WHEN r.status IN ('completed', 'failed', 'killed') THEN r.status ELSE 'interrupted' END,
                        CAST(r.started_at AS REAL), CAST(r.finished_at AS REAL),
                        CASE WHEN json_valid(r.params) THEN r.params ELSE '{}' END,
                        CASE WHEN json_valid(r.env) THEN r.env ELSE '{}' END,
                        CASE WHEN json_valid(r.git) THEN r.git ELSE '{}' END,
                        CASE WHEN json_valid(r.tags) THEN r.tags ELSE '{}' END,
                        NULL, CAST(r.heartbeat AS REAL)
                 FROM src.runs r JOIN src.experiments e ON e.id = r.experiment_id
                 WHERE CAST(r.id AS TEXT) IN (SELECT id FROM temp.ks_new_runs);
             INSERT INTO main.metrics(run_id, key, step, value, ts)
                 SELECT CAST(run_id AS TEXT), CAST(key AS TEXT), CAST(step AS INTEGER), CAST(value AS REAL), CAST(ts AS REAL)
                 FROM src.metrics WHERE CAST(run_id AS TEXT) IN (SELECT id FROM temp.ks_new_runs)
                   AND typeof(value) IN ('integer', 'real');
             INSERT INTO main.artifacts(run_id, kind, name, uri, revision, size, meta, ts)
                 SELECT CAST(run_id AS TEXT), CAST(kind AS TEXT), CAST(name AS TEXT), CAST(uri AS TEXT), revision,
                        CAST(size AS INTEGER), CASE WHEN json_valid(meta) THEN meta ELSE '{}' END, CAST(ts AS REAL)
                 FROM src.artifacts WHERE CAST(run_id AS TEXT) IN (SELECT id FROM temp.ks_new_runs);",
        )?;
        let n: i64 = tx.query_row("SELECT COUNT(*) FROM temp.ks_new_runs", [], |r| r.get(0))?;
        tx.execute_batch("DROP TABLE temp.ks_new_runs")?;
        tx.commit()?;
        Ok(n as usize)
    })();
    let _ = c.execute("DETACH DATABASE src", []);
    res
}

fn check_restore_space(total: u64, free: u64) -> RpcResult<()> {
    let required = total.saturating_add(64 << 20);
    if required > free {
        return Err(RpcError::new(
            codes::TOO_LARGE,
            format!(
                "restoring needs {required} bytes including a 64 MiB reserve, but only {free} are free"
            ),
        ));
    }
    Ok(())
}

fn restore(ctx: &Ctx, p: RestoreParams) -> RpcResult<Value> {
    ctx.require("workspace")?;
    if p.overwrite && !p.confirm {
        return Err(RpcError::confirm(
            "overwriting files that differ from the archive",
        ));
    }
    let ar = ctx.root(&p.archive.root)?;
    let (_, f, _) = crate::fs::open_regular(ar, &p.archive.path)?;
    let (mut z, c) = check_archive(f)?;
    let dest = ctx.root(&p.dest.root)?;
    dest.check_writable()?;
    let d = resolve(dest, &p.dest.path, false, OFlags::PATH)?;
    let dest_rel = d.rel.clone();
    if let Some(free) = jobs::free_space(&dest.abs(&dest_rel)) {
        check_restore_space(c.total, free)?;
    }
    let states = compare(dest, &dest_rel, &c);
    let mut written = 0usize;
    let mut unchanged = 0usize;
    let mut conflicts = Vec::new();
    let mut errors = Vec::new();
    let mut prog = Progress {
        ctx,
        op: "restore",
        total_files: c.index.len(),
        total_bytes: c.total,
        files: 0,
        bytes: 0,
        last: Instant::now(),
    };
    for s in &states {
        let path = s["path"].as_str().unwrap_or_default();
        let (i, size, sha) = &c.index[path];
        match s["state"].as_str() {
            Some("same") => {
                unchanged += 1;
                continue;
            }
            Some("differs") if !p.overwrite => {
                conflicts.push(path.to_string());
                continue;
            }
            Some("blocked") => {
                errors.push(json!({"path": path, "error": "destination is not a regular file"}));
                continue;
            }
            _ => {}
        }
        let r = (|| -> RpcResult<()> {
            let mut out = AtomicFile::create(dest, &join(&dest_rel, path), true)?;
            let mut entry = z
                .by_index(*i)
                .map_err(|e| RpcError::bad_request(e.to_string()))?;
            let mode = entry.unix_mode().unwrap_or(0o644) & 0o755;
            let (_, got) = copy_hashed(&mut entry, &mut out.file, *size)?;
            if &got != sha {
                return Err(RpcError::bad_request(
                    "checksum mismatch: archive is corrupt or was modified",
                ));
            }
            rustix::fs::fchmod(&out.file, rustix::fs::Mode::from_raw_mode(mode | 0o600))?;
            out.commit(p.overwrite)?;
            Ok(())
        })();
        match r {
            Ok(()) => written += 1,
            Err(e) => errors.push(json!({"path": path, "error": e.message})),
        }
        prog.tick(*size);
    }
    let mut extras = json!({});
    if p.experiments
        && let Some(&i) = c.extra.get("experiments")
    {
        let r = (|| -> RpcResult<usize> {
            let dir = tempfile::tempdir_in(&ctx.cfg.data_dir)?;
            let tmp = dir.path().join("experiments.db");
            let mut entry = z
                .by_index(i)
                .map_err(|e| RpcError::bad_request(e.to_string()))?;
            let size = entry.size();
            let mut f = std::fs::File::create_new(&tmp)?;
            let (n, sha) = copy_hashed(&mut entry, &mut f, size)?;
            let meta = &c.manifest["included"]["experiments"];
            if meta["size"] != n || meta["sha256"] != sha {
                return Err(RpcError::bad_request(
                    "experiment database checksum or size mismatch",
                ));
            }
            drop(f);
            merge_experiments(ctx, &tmp)
        })();
        extras["experiments"] = match r {
            Ok(n) => json!({"runs_added": n}),
            Err(e) => json!({"error": e.message}),
        };
    }
    if p.settings
        && let Some(&i) = c.extra.get("settings")
    {
        let mut raw = Vec::new();
        z.by_index(i)
            .map_err(|e| RpcError::bad_request(e.to_string()))?
            .take(256 * 1024)
            .read_to_end(&mut raw)?;
        let r = serde_json::from_slice::<Value>(&raw)
            .map_err(RpcError::from)
            .and_then(|v| settings::validate(&v).map(|_| v))
            .and_then(|v| {
                settings::write_private(&settings::path(ctx), &serde_json::to_vec_pretty(&v)?)
            });
        extras["settings"] = match r {
            Ok(()) => json!({"restored": true}),
            Err(e) => json!({"error": e.message}),
        };
    }
    Ok(
        json!({"written": written, "unchanged": unchanged, "conflicts": conflicts, "errors": errors, "extras": extras,
              "dest": {"root": dest.id, "path": dest_rel}}),
    )
}

async fn pip_freeze(ctx: &Ctx) -> Option<String> {
    let mut c = util::command(ctx.python());
    c.args([
        "-m",
        "pip",
        "freeze",
        "--local",
        "--disable-pip-version-check",
    ])
    .env("PYTHONSAFEPATH", "1");
    if let Ok(d) = std::env::current_dir() {
        c.current_dir(d);
    }
    let out = util::run(c, Duration::from_secs(60), 4 << 20, None)
        .await
        .ok()
        .filter(|c| c.ok())?;
    // Drop editable/VCS lines whose URLs can carry tokens.
    let s: String = out
        .stdout_str()
        .lines()
        .filter(|l| !l.contains("://") && !l.starts_with("-e "))
        .map(|l| format!("{l}\n"))
        .collect();
    Some(s)
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    ctx.require("workspace")?;
    let blocking = |f: Box<dyn FnOnce(&Ctx) -> RpcResult<Value> + Send>| {
        let ctx = ctx.clone();
        async move {
            tokio::task::spawn_blocking(move || f(&ctx))
                .await
                .map_err(|e| RpcError::internal(e.to_string()))?
        }
    };
    let v = match m {
        "workspace.plan" => {
            let p: PlanParams = params(p)?;
            blocking(Box::new(move |c| plan(c, p))).await?
        }
        "workspace.export" => {
            let p: ExportParams = params(p)?;
            let freeze = if p.pip_freeze {
                pip_freeze(ctx).await
            } else {
                None
            };
            blocking(Box::new(move |c| export(c, p, freeze))).await?
        }
        "workspace.restore_plan" => {
            let p: RestoreParams = params(p)?;
            blocking(Box::new(move |c| restore_plan(c, p))).await?
        }
        "workspace.restore" => {
            let p: RestoreParams = params(p)?;
            blocking(Box::new(move |c| restore(c, p))).await?
        }
        _ => return Err(unknown(m)),
    };
    Ok(v.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_credentials_and_noise() {
        let b = |p: &str| classify_path(p, 10).0;
        assert_eq!(b("src/main.py"), Status::Include);
        assert_eq!(b(".env"), Status::Blocked);
        assert_eq!(b("app/.env.production"), Status::Blocked);
        assert_eq!(b(".env.example"), Status::Include);
        assert_eq!(b("deploy/server.pem"), Status::Blocked);
        assert_eq!(b(".ssh/config"), Status::Blocked);
        assert_eq!(b("home/.claude/settings.json"), Status::Blocked);
        assert_eq!(b(".codex/auth.json"), Status::Blocked);
        assert_eq!(b("x/.config/gh/hosts.yml"), Status::Blocked);
        assert_eq!(b(".git/config"), Status::Blocked);
        assert_eq!(b("kaggle.json"), Status::Blocked);
        assert_eq!(b(".bash_history"), Status::Blocked);
        assert_eq!(b("node_modules/a/index.js"), Status::Skip);
        assert_eq!(b("pkg/__pycache__/m.pyc"), Status::Skip);
        assert_eq!(b("checkpoints/model.safetensors"), Status::Optional);
        assert_eq!(
            classify_path("data/big.csv", LARGE_FILE + 1).0,
            Status::Optional
        );
    }

    #[test]
    fn detects_secret_shapes() {
        assert!(looks_secret(
            b"key = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123'"
        ));
        assert!(looks_secret(b"-----BEGIN OPENSSH PRIVATE KEY-----\nabc"));
        // Construct synthetic credentials only in memory.
        assert!(looks_secret(
            format!("token: ghp_{}", "A".repeat(38)).as_bytes()
        ));
        assert!(looks_secret(
            format!("HF = \"hf_{}\"", "A".repeat(32)).as_bytes()
        ));
        assert!(looks_secret(
            format!("AWS=AKIA{}", "A".repeat(16)).as_bytes()
        ));
        assert!(looks_secret(
            b"{\"api_key\": \"0123456789abcdef0123456789abcdef\"}"
        ));
        assert!(!looks_secret(
            b"import os\nkey = os.environ['ANTHROPIC_API_KEY']\n"
        ));
        assert!(!looks_secret(b"learning_rate = 0.001\n"));
    }

    fn zip_with(entries: &[(&str, &[u8])], symlink: Option<&str>) -> std::fs::File {
        let f = tempfile::tempfile().unwrap();
        let mut z = zip::ZipWriter::new(f);
        for (n, d) in entries {
            z.start_file(*n, options()).unwrap();
            z.write_all(d).unwrap();
        }
        if let Some(s) = symlink {
            z.add_symlink(s, "/etc/passwd", options()).unwrap();
        }
        let mut f = z.finish().unwrap();
        use std::io::Seek;
        f.rewind().unwrap();
        f
    }

    fn manifest(files: &[(&str, &[u8])]) -> Vec<u8> {
        let list: Vec<Value> = files
            .iter()
            .map(|(p, d)| json!({"path": p, "size": d.len(), "sha256": hex(&Sha256::digest(d))}))
            .collect();
        serde_json::to_vec(&json!({"format": FORMAT, "version": 1, "files": list})).unwrap()
    }

    #[test]
    fn restore_space_reports_the_same_reserve_it_enforces() {
        let required = 956 + (64 << 20);
        check_restore_space(956, required).unwrap();
        let err = check_restore_space(956, required - 1).unwrap_err();
        assert!(err.message.contains(&required.to_string()));
        assert!(err.message.contains("64 MiB"));
    }

    #[test]
    fn archive_checks() {
        let m = manifest(&[("a.txt", b"hi")]);
        assert!(check_archive(zip_with(&[(MANIFEST, &m), ("files/a.txt", b"hi")], None)).is_ok());
        // traversal
        let err = check_archive(zip_with(
            &[(MANIFEST, &m), ("files/../../etc/x", b"hi")],
            None,
        ))
        .err()
        .unwrap();
        assert!(err.message.contains("unexpected entry"), "{}", err.message);
        // absolute
        assert!(check_archive(zip_with(&[(MANIFEST, &m), ("/etc/passwd", b"x")], None)).is_err());
        // symlink
        let err = check_archive(zip_with(
            &[(MANIFEST, &m), ("files/a.txt", b"hi")],
            Some("files/link"),
        ))
        .err()
        .unwrap();
        assert!(err.message.contains("symbolic link"));
        // missing manifest / missing listed file
        assert!(check_archive(zip_with(&[("files/a.txt", b"hi")], None)).is_err());
        assert!(check_archive(zip_with(&[(MANIFEST, &m)], None)).is_err());
        // zip bomb: 64 MiB of zeros compresses far beyond the ratio limit
        let zeros = vec![0u8; 64 << 20];
        let mb = manifest(&[("z.bin", &zeros)]);
        let err = check_archive(zip_with(&[(MANIFEST, &mb), ("files/z.bin", &zeros)], None))
            .err()
            .unwrap();
        assert!(err.message.contains("compression ratio"), "{}", err.message);
    }

    #[test]
    fn extraction_stops_at_the_declared_size() {
        // An entry whose data inflates past the size its header declares
        // (a lying zip bomb) is cut off, not written out in full.
        let mut out = Vec::new();
        let err = copy_hashed(&mut &[7u8; 10_000][..], &mut out, 4096).unwrap_err();
        assert_eq!(err.code, codes::TOO_LARGE);
        assert!(
            out.len() <= 4096,
            "wrote {} bytes past the bound",
            out.len()
        );
        let (n, _) = copy_hashed(&mut &[7u8; 4096][..], &mut Vec::new(), 4096).unwrap();
        assert_eq!(n, 4096);
    }
}
