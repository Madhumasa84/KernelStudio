//! Filesystem service. Every operation resolves paths through
//! [`confine::resolve`] and then acts on file descriptors, never on path
//! strings, so validation and use refer to the same objects. Search finds
//! its entries by name (the `ignore` crate, for `.gitignore` rules), so it
//! resolves each one again before reporting or reading it.

pub mod confine;
pub mod watch;

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fs::File;
use std::io::{Read, Seek, SeekFrom, Write};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::FileExt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ks_protocol::codes;
use rustix::fs::{
    AtFlags, Dir, FileType, Mode, OFlags, RenameFlags, Stat, fstat, fstatvfs, mkdirat, openat,
    readlinkat, renameat_with, statat, symlinkat, unlinkat,
};
use rustix::io::Errno;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::lsp::Servers;
use crate::outbox::Outbox;
use crate::server::{Ctx, PathRef, Reply, params, unknown};
use confine::{Resolved, Root, check_name, file_kind, lstat_exact, mtime_ms, resolve, revision};

/// Largest file returned whole by `fs.read` (editor buffers).
pub const MAX_READ: u64 = 6 * 1024 * 1024;
/// Largest chunk for `fs.read_chunk` / `fs.upload_chunk`.
pub const MAX_CHUNK: usize = 4 * 1024 * 1024;
const DEFAULT_PAGE: usize = 500;
const MAX_PAGE: usize = 5000;
/// Directory entries scanned before a listing is marked truncated.
const MAX_SCAN: usize = 200_000;
const MAX_TREE_ENTRIES: usize = 200_000;
const MAX_TREE_DEPTH: usize = 256;
const MAX_UPLOADS: usize = 16;

pub struct FsState {
    uploads: Mutex<HashMap<u64, Upload>>,
    next_upload: AtomicU64,
    pub watcher: watch::Watcher,
}

struct Upload {
    root: String,
    parent: OwnedFd,
    tmp: OsString,
    name: OsString,
    rel: String,
    size: u64,
    written: u64,
    file: File,
    overwrite: bool,
    last: Instant,
}

impl FsState {
    pub fn new(out: Outbox, lsp: Arc<Servers>) -> Self {
        FsState {
            uploads: Mutex::new(HashMap::new()),
            next_upload: AtomicU64::new(1),
            watcher: watch::Watcher::new(out, lsp),
        }
    }

    pub fn stop(&self) {
        self.watcher.stop();
        let mut ups = self.uploads.lock().unwrap();
        for (_, u) in ups.drain() {
            let _ = unlinkat(&u.parent, &u.tmp, AtFlags::empty());
        }
    }

    /// Abandoned uploads leave temp files behind; remove them.
    pub fn expire_uploads(&self, max_idle: Duration) {
        let mut ups = self.uploads.lock().unwrap();
        ups.retain(|_, u| {
            let keep = u.last.elapsed() < max_idle;
            if !keep {
                let _ = unlinkat(&u.parent, &u.tmp, AtFlags::empty());
            }
            keep
        });
    }
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value, att: Vec<u8>) -> RpcResult<Reply> {
    match m {
        "fs.watch" => {
            let p: PathRef = params(p)?;
            let root = ctx.root(&p.root)?;
            let res = resolve(root, &p.path, true, OFlags::PATH | OFlags::DIRECTORY)?;
            res.file()?;
            ctx.fs.watcher.watch(&ctx.roots, root, &res.rel)?;
            Ok(json!({"root": root.id, "path": res.rel}).into())
        }
        "fs.unwatch" => {
            let p: PathRef = params(p)?;
            let root = ctx.root(&p.root)?;
            ctx.fs.watcher.unwatch(&root.abs(&p.path));
            Ok(json!({}).into())
        }
        _ => {
            let ctx = ctx.clone();
            let m = m.to_string();
            tokio::task::spawn_blocking(move || handle(&ctx, &m, p, att))
                .await
                .map_err(|e| RpcError::internal(format!("filesystem task failed: {e}")))?
        }
    }
}

fn handle(ctx: &Ctx, m: &str, p: Value, att: Vec<u8>) -> RpcResult<Reply> {
    match m {
        "fs.roots" => roots(ctx),
        "fs.list" => list(ctx, params(p)?),
        "fs.stat" => stat(ctx, params(p)?),
        "fs.read" => read(ctx, params(p)?),
        "fs.read_chunk" => read_chunk(ctx, params(p)?),
        "fs.write" => write(ctx, params(p)?, att),
        "fs.create" => create(ctx, params(p)?),
        "fs.move" => move_(ctx, params(p)?),
        "fs.copy" => copy(ctx, params(p)?),
        "fs.delete" => delete(ctx, params(p)?),
        "fs.search" => search(ctx, params(p)?),
        "fs.upload_begin" => upload_begin(ctx, params(p)?),
        "fs.upload_chunk" => upload_chunk(ctx, params(p)?, att),
        "fs.upload_finish" => upload_finish(ctx, params(p)?),
        "fs.upload_cancel" => upload_cancel(ctx, params(p)?),
        _ => Err(unknown(m)),
    }
}

fn roots(ctx: &Ctx) -> RpcResult<Reply> {
    let roots: Vec<Value> = ctx
        .roots
        .iter()
        .map(|r| {
            let disk = fstatvfs(r.fd()).ok().map(|v| {
                json!({"total": v.f_blocks * v.f_frsize, "free": v.f_bavail * v.f_frsize})
            });
            json!({"id": r.id, "label": r.label, "path": r.path, "writable": r.writable, "disk": disk})
        })
        .collect();
    Ok(json!({ "roots": roots }).into())
}

fn name_str(n: &OsStr) -> String {
    n.to_string_lossy().into_owned()
}

/// Metadata for one directory entry, as sent to clients.
pub fn entry_json(
    root: &Root,
    dir_rel: &str,
    name: &OsStr,
    st: &Stat,
    dirfd: BorrowedFd<'_>,
) -> Value {
    let kind = file_kind(st);
    let mut v = json!({
        "name": name_str(name),
        "kind": kind,
        "size": st.st_size as u64,
        "mtime": mtime_ms(st),
        "mode": st.st_mode & 0o7777,
    });
    if std::str::from_utf8(name.as_bytes()).is_err() {
        v["non_utf8"] = json!(true);
    }
    if kind == "symlink" {
        let target = readlinkat(dirfd, name, Vec::new())
            .map(|t| t.to_string_lossy().into_owned())
            .unwrap_or_default();
        let rel = if dir_rel.is_empty() {
            name_str(name)
        } else {
            format!("{dir_rel}/{}", name_str(name))
        };
        let tkind = match resolve(root, &rel, true, OFlags::PATH) {
            Ok(r) => match r.file.as_ref().and_then(|f| fstat(f).ok()) {
                Some(t) => file_kind(&t),
                None => "broken",
            },
            Err(e) if e.code == codes::OUTSIDE_WORKSPACE => "outside",
            Err(_) => "broken",
        };
        v["link"] = json!({"target": target, "kind": tkind});
    }
    v
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ListParams {
    root: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    limit: Option<usize>,
}

fn list(ctx: &Ctx, p: ListParams) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    let res = resolve(root, &p.path, true, OFlags::RDONLY | OFlags::DIRECTORY)?;
    let dirfd = res.file()?;
    let limit = p.limit.unwrap_or(DEFAULT_PAGE).clamp(1, MAX_PAGE);

    let mut names: Vec<(bool, OsString)> = Vec::new();
    let mut truncated = false;
    let mut dir = Dir::read_from(dirfd)?;
    while let Some(entry) = dir.read() {
        let entry = entry?;
        let n = entry.file_name().to_bytes();
        if n == b"." || n == b".." {
            continue;
        }
        if names.len() >= MAX_SCAN {
            truncated = true;
            break;
        }
        let is_dir = match entry.file_type() {
            FileType::Directory => true,
            FileType::Unknown => statat(dirfd, entry.file_name(), AtFlags::SYMLINK_NOFOLLOW)
                .map(|s| file_kind(&s) == "dir")
                .unwrap_or(false),
            _ => false,
        };
        names.push((is_dir, OsStr::from_bytes(n).to_os_string()));
    }
    names.sort_by(|a, b| {
        b.0.cmp(&a.0).then_with(|| {
            let (x, y) = (
                a.1.to_string_lossy().to_lowercase(),
                b.1.to_string_lossy().to_lowercase(),
            );
            x.cmp(&y).then_with(|| a.1.cmp(&b.1))
        })
    });
    let total = names.len();
    let entries: Vec<Value> = names
        .iter()
        .skip(p.offset)
        .take(limit)
        .filter_map(|(_, n)| {
            // Entries may vanish between readdir and stat; skip those.
            let st = statat(dirfd, n.as_os_str(), AtFlags::SYMLINK_NOFOLLOW).ok()?;
            Some(entry_json(root, &res.rel, n, &st, dirfd.as_fd()))
        })
        .collect();
    Ok(json!({
        "root": root.id, "path": res.rel, "entries": entries, "total": total,
        "offset": p.offset, "truncated": truncated, "writable": root.writable,
    })
    .into())
}

fn stat(ctx: &Ctx, p: PathRef) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    let res = resolve(root, &p.path, true, OFlags::PATH)?;
    let Some(fd) = &res.file else {
        return Ok(json!({"exists": false, "path": res.rel}).into());
    };
    let st = fstat(fd)?;
    Ok(json!({
        "exists": true, "path": res.rel, "kind": file_kind(&st), "size": st.st_size as u64,
        "mtime": mtime_ms(&st), "mode": st.st_mode & 0o7777, "revision": revision(&st),
        "writable": root.writable,
    })
    .into())
}

/// Open a regular file for reading. `O_NONBLOCK` keeps FIFOs and devices
/// from hanging the open; non-regular files are refused.
pub fn open_regular(root: &Root, path: &str) -> RpcResult<(Resolved, File, Stat)> {
    let res = resolve(
        root,
        path,
        true,
        OFlags::RDONLY | OFlags::NONBLOCK | OFlags::NOCTTY,
    )?;
    let fd = res.file()?.try_clone()?;
    let st = fstat(&fd)?;
    if file_kind(&st) != "file" {
        return Err(RpcError::bad_request(format!(
            "{} is not a regular file",
            res.rel
        )));
    }
    Ok((res, File::from(fd), st))
}

pub fn is_binary(data: &[u8]) -> bool {
    data[..data.len().min(8000)].contains(&0) || std::str::from_utf8(data).is_err()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadParams {
    root: String,
    path: String,
    #[serde(default)]
    max_bytes: Option<u64>,
}

fn read(ctx: &Ctx, p: ReadParams) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    let (res, mut file, st) = open_regular(root, &p.path)?;
    let max = p.max_bytes.unwrap_or(MAX_READ).min(MAX_READ);
    let size = st.st_size as u64;
    if size > max {
        return Err(RpcError::new(
            codes::TOO_LARGE,
            format!("{} is {size} bytes; the limit is {max}", res.rel),
        )
        .hint("Use download or preview for large files.")
        .details(json!({"size": size})));
    }
    let mut buf = Vec::with_capacity(size as usize);
    (&mut file).take(max + 1).read_to_end(&mut buf)?;
    if buf.len() as u64 > max {
        return Err(RpcError::new(codes::TOO_LARGE, "file grew while reading")
            .details(json!({"size": buf.len()})));
    }
    Ok(Reply::with(
        json!({"path": res.rel, "revision": revision(&st), "size": buf.len(), "binary": is_binary(&buf),
               "mtime": mtime_ms(&st), "writable": root.writable}),
        buf,
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChunkParams {
    root: String,
    path: String,
    offset: u64,
    length: usize,
}

fn read_chunk(ctx: &Ctx, p: ChunkParams) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    let (_, file, st) = open_regular(root, &p.path)?;
    let len = p.length.min(MAX_CHUNK);
    let mut buf = vec![0u8; len];
    let mut n = 0;
    while n < len {
        match file.read_at(&mut buf[n..], p.offset + n as u64)? {
            0 => break,
            k => n += k,
        }
    }
    buf.truncate(n);
    let size = st.st_size as u64;
    Ok(Reply::with(
        json!({"offset": p.offset, "length": n, "size": size, "eof": p.offset + n as u64 >= size, "revision": revision(&st)}),
        buf,
    ))
}

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

fn tmp_name(name: &OsStr) -> OsString {
    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let base: String = name.to_string_lossy().chars().take(180).collect();
    OsString::from(format!(".{base}.ks-{}-{n}.tmp", std::process::id()))
}

/// Create a fresh temp file next to `name` in `parent`.
fn create_tmp(parent: BorrowedFd<'_>, name: &OsStr, mode: u32) -> RpcResult<(OsString, File)> {
    let tmp = tmp_name(name);
    let fd = openat(
        parent,
        &tmp,
        OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::from_raw_mode(mode),
    )?;
    Ok((tmp, File::from(fd)))
}

/// A file written through a temp file and renamed into place on
/// [`AtomicFile::commit`]; dropped uncommitted, the temp file is removed.
/// Used for streams too large to hold in memory (archives, restores).
pub struct AtomicFile {
    parent: OwnedFd,
    tmp: OsString,
    name: OsString,
    rel: String,
    pub file: File,
    committed: bool,
}

impl AtomicFile {
    pub fn create(root: &Root, rel: &str, create_parents: bool) -> RpcResult<AtomicFile> {
        root.check_writable()?;
        if create_parents && let Some((dir, _)) = rel.rsplit_once('/') {
            mkdirs(root, dir)?;
        }
        let res = resolve(root, rel, true, OFlags::PATH)?;
        let name = res.name()?.to_os_string();
        let (tmp, file) = create_tmp(res.parent.as_fd(), &name, 0o644)?;
        Ok(AtomicFile {
            parent: res.parent,
            tmp,
            name,
            rel: res.rel,
            file,
            committed: false,
        })
    }

    /// fsync and rename into place. Without `replace`, an existing target is
    /// never overwritten (`already_exists`).
    pub fn commit(mut self, replace: bool) -> RpcResult<Written> {
        self.file.sync_all()?;
        let flags = if replace {
            RenameFlags::empty()
        } else {
            RenameFlags::NOREPLACE
        };
        renameat_with(&self.parent, &self.tmp, &self.parent, &self.name, flags).map_err(|e| {
            if e == Errno::EXIST {
                RpcError::new(
                    codes::ALREADY_EXISTS,
                    format!("{} already exists", self.rel),
                )
            } else {
                e.into()
            }
        })?;
        self.committed = true;
        let st = fstat(&self.file)?;
        Ok(Written {
            rel: self.rel.clone(),
            revision: revision(&st),
            size: st.st_size as u64,
        })
    }
}

impl Drop for AtomicFile {
    fn drop(&mut self) {
        if !self.committed {
            let _ = unlinkat(&self.parent, &self.tmp, AtFlags::empty());
        }
    }
}

/// Outcome of [`write_atomic`].
pub struct Written {
    pub rel: String,
    pub revision: String,
    pub size: u64,
}

/// Write `data` to `rel` by writing a temp file in the same directory and
/// renaming it over the target, so readers never see a partial file.
///
/// * `expected` — revision the caller last saw. If the file changed since,
///   the write is refused with `conflict` unless `force` is set. Writing to
///   an existing file with no expected revision is also a conflict, so a
///   client can never silently clobber a file it has not read (e.g. one an
///   agent just created).
/// * Symlinks in final position are written *through* (to their target,
///   which must be inside the root), as editors do.
pub fn write_atomic(
    root: &Root,
    rel: &str,
    data: &[u8],
    expected: Option<&str>,
    force: bool,
    create_parents: bool,
) -> RpcResult<Written> {
    root.check_writable()?;
    if create_parents && let Some((dir, _)) = rel.rsplit_once('/') {
        mkdirs(root, dir)?;
    }
    let res = resolve(root, rel, true, OFlags::PATH)?;
    let name = res.name()?.to_os_string();
    let current = match &res.file {
        Some(fd) => {
            let st = fstat(fd)?;
            if file_kind(&st) != "file" {
                return Err(RpcError::bad_request(format!(
                    "{} is not a regular file",
                    res.rel
                )));
            }
            if st.st_mode & 0o222 == 0 && !force {
                return Err(RpcError::new(
                    codes::PERMISSION_DENIED,
                    format!("{} is read-only", res.rel),
                ));
            }
            Some(st)
        }
        None => None,
    };
    let cur_rev = current.as_ref().map(revision);
    if !force && cur_rev.as_deref() != expected {
        let msg = match (&cur_rev, expected) {
            (Some(_), None) => "file already exists",
            (None, Some(_)) => "file was deleted since it was opened",
            _ => "file changed since it was opened",
        };
        return Err(
            RpcError::new(codes::CONFLICT, format!("{}: {msg}", res.rel))
                .hint("Reload the file or compare changes before overwriting.")
                .details(json!({"current_revision": cur_rev})),
        );
    }
    let mode = current
        .as_ref()
        .map(|s| s.st_mode & 0o7777)
        .unwrap_or(0o644);
    let (tmp, mut file) = create_tmp(res.parent.as_fd(), &name, mode)?;
    let cleanup = |e: RpcError| {
        let _ = unlinkat(&res.parent, &tmp, AtFlags::empty());
        e
    };
    file.write_all(data).map_err(|e| cleanup(e.into()))?;
    if current.is_some() {
        rustix::fs::fchmod(&file, Mode::from_raw_mode(mode)).map_err(|e| cleanup(e.into()))?;
    }
    file.sync_all().map_err(|e| cleanup(e.into()))?;
    // Narrow the race with concurrent writers: re-check right before rename.
    if !force {
        let now = statat(&res.parent, &name, AtFlags::SYMLINK_NOFOLLOW)
            .ok()
            .map(|s| revision(&s));
        if now != cur_rev {
            return Err(cleanup(
                RpcError::new(
                    codes::CONFLICT,
                    format!("{}: file changed while saving", res.rel),
                )
                .details(json!({"current_revision": now})),
            ));
        }
    }
    let flags = if current.is_none() && !force {
        RenameFlags::NOREPLACE
    } else {
        RenameFlags::empty()
    };
    renameat_with(&res.parent, &tmp, &res.parent, &name, flags).map_err(|e| {
        cleanup(if e == Errno::EXIST {
            RpcError::new(
                codes::CONFLICT,
                format!("{}: file was created concurrently", res.rel),
            )
        } else {
            e.into()
        })
    })?;
    let st = fstat(&file)?;
    Ok(Written {
        rel: res.rel,
        revision: revision(&st),
        size: data.len() as u64,
    })
}

/// `mkdir -p` beneath the root.
pub fn mkdirs(root: &Root, rel: &str) -> RpcResult<()> {
    let comps = confine::components(rel)?;
    let mut cur = String::new();
    for c in comps {
        if !cur.is_empty() {
            cur.push('/');
        }
        cur.push_str(&c.to_string_lossy());
        let res = resolve(root, &cur, true, OFlags::PATH)?;
        match &res.file {
            Some(fd) if file_kind(&fstat(fd)?) == "dir" => {}
            Some(_) => {
                return Err(RpcError::bad_request(format!(
                    "{} is not a directory",
                    res.rel
                )));
            }
            None => match mkdirat(&res.parent, res.name()?, Mode::from_raw_mode(0o755)) {
                Ok(()) | Err(Errno::EXIST) => {}
                Err(e) => return Err(e.into()),
            },
        }
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct WriteParams {
    root: String,
    path: String,
    /// UTF-8 text. When absent, the frame attachment is written.
    #[serde(default)]
    content: Option<String>,
    #[serde(default)]
    expected_revision: Option<String>,
    #[serde(default)]
    force: bool,
}

fn write(ctx: &Ctx, p: WriteParams, att: Vec<u8>) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    let data = match &p.content {
        Some(s) => s.as_bytes(),
        None => &att[..],
    };
    let w = write_atomic(
        root,
        &p.path,
        data,
        p.expected_revision.as_deref(),
        p.force,
        false,
    )?;
    Ok(json!({"path": w.rel, "revision": w.revision, "size": w.size}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateParams {
    root: String,
    path: String,
    #[serde(default)]
    dir: bool,
}

fn create(ctx: &Ctx, p: CreateParams) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    root.check_writable()?;
    let res = resolve(root, &p.path, false, OFlags::PATH)?;
    let name = res.name()?;
    check_name(&name.to_string_lossy())?;
    if res.exists() {
        return Err(RpcError::new(
            codes::ALREADY_EXISTS,
            format!("{} already exists", res.rel),
        ));
    }
    if p.dir {
        mkdirat(&res.parent, name, Mode::from_raw_mode(0o755))?;
    } else {
        openat(
            &res.parent,
            name,
            OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::from_raw_mode(0o644),
        )?;
    }
    Ok(json!({"path": res.rel}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MoveParams {
    root: String,
    path: String,
    to_root: Option<String>,
    to_path: String,
    #[serde(default)]
    overwrite: bool,
    #[serde(default)]
    confirm: bool,
}

fn move_(ctx: &Ctx, p: MoveParams) -> RpcResult<Reply> {
    let src_root = ctx.root(&p.root)?;
    let dst_root = ctx.root(p.to_root.as_deref().unwrap_or(&p.root))?;
    src_root.check_writable()?;
    dst_root.check_writable()?;
    let s = resolve(src_root, &p.path, false, OFlags::PATH)?;
    s.file()?;
    let d = resolve(dst_root, &p.to_path, false, OFlags::PATH)?;
    check_name(&d.name()?.to_string_lossy())?;
    let same_root = src_root.id == dst_root.id;
    if same_root && s.rel == d.rel {
        return Ok(json!({"path": d.rel}).into());
    }
    if same_root && d.rel.starts_with(&format!("{}/", s.rel)) {
        return Err(RpcError::bad_request("cannot move a folder into itself"));
    }
    if d.exists() {
        if !p.overwrite {
            return Err(RpcError::new(
                codes::ALREADY_EXISTS,
                format!("{} already exists", d.rel),
            ));
        }
        if !p.confirm {
            return Err(RpcError::confirm("overwriting an existing file"));
        }
    }
    let flags = if p.overwrite {
        RenameFlags::empty()
    } else {
        RenameFlags::NOREPLACE
    };
    match renameat_with(&s.parent, s.name()?, &d.parent, d.name()?, flags) {
        Ok(()) => {}
        Err(Errno::XDEV) => {
            // Different filesystems: copy, then remove the source.
            if d.exists() {
                remove_tree(d.parent.as_fd(), d.name()?, 0)?;
            }
            let mut budget = 0;
            copy_tree(
                s.parent.as_fd(),
                s.name()?,
                d.parent.as_fd(),
                d.name()?,
                &mut budget,
                0,
            )?;
            remove_tree(s.parent.as_fd(), s.name()?, 0)?;
        }
        Err(Errno::EXIST | Errno::NOTEMPTY) => {
            return Err(RpcError::new(
                codes::ALREADY_EXISTS,
                format!("{} already exists", d.rel),
            ));
        }
        Err(e) => return Err(e.into()),
    }
    Ok(json!({"path": d.rel}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CopyParams {
    root: String,
    path: String,
    to_root: Option<String>,
    to_path: String,
}

fn copy(ctx: &Ctx, p: CopyParams) -> RpcResult<Reply> {
    let src_root = ctx.root(&p.root)?;
    let dst_root = ctx.root(p.to_root.as_deref().unwrap_or(&p.root))?;
    dst_root.check_writable()?;
    let s = resolve(src_root, &p.path, false, OFlags::PATH)?;
    s.file()?;
    let d = resolve(dst_root, &p.to_path, false, OFlags::PATH)?;
    check_name(&d.name()?.to_string_lossy())?;
    if d.exists() {
        return Err(RpcError::new(
            codes::ALREADY_EXISTS,
            format!("{} already exists", d.rel),
        ));
    }
    if src_root.id == dst_root.id && d.rel.starts_with(&format!("{}/", s.rel)) {
        return Err(RpcError::bad_request("cannot copy a folder into itself"));
    }
    let mut count = 0;
    if let Err(e) = copy_tree(
        s.parent.as_fd(),
        s.name()?,
        d.parent.as_fd(),
        d.name()?,
        &mut count,
        0,
    ) {
        let _ = remove_tree(d.parent.as_fd(), d.name()?, 0);
        return Err(e);
    }
    Ok(json!({"path": d.rel, "entries": count}).into())
}

/// Recursive copy through file descriptors. Symlinks are copied as links
/// (never followed); devices, FIFOs and sockets are skipped.
fn copy_tree(
    sp: BorrowedFd<'_>,
    sn: &OsStr,
    dp: BorrowedFd<'_>,
    dn: &OsStr,
    count: &mut usize,
    depth: usize,
) -> RpcResult<()> {
    *count += 1;
    if *count > MAX_TREE_ENTRIES || depth > MAX_TREE_DEPTH {
        return Err(RpcError::new(codes::TOO_LARGE, "too many entries to copy"));
    }
    let st = statat(sp, sn, AtFlags::SYMLINK_NOFOLLOW)?;
    let mode = st.st_mode & 0o7777;
    match FileType::from_raw_mode(st.st_mode as _) {
        FileType::Directory => {
            mkdirat(dp, dn, Mode::from_raw_mode(mode | 0o700))?;
            let s = openat(
                sp,
                sn,
                OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?;
            let d = openat(
                dp,
                dn,
                OFlags::PATH | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::empty(),
            )?;
            let mut dir = Dir::read_from(&s)?;
            while let Some(e) = dir.read() {
                let e = e?;
                let n = e.file_name().to_bytes();
                if n == b"." || n == b".." {
                    continue;
                }
                let n = OsStr::from_bytes(n);
                copy_tree(s.as_fd(), n, d.as_fd(), n, count, depth + 1)?;
            }
        }
        FileType::RegularFile => {
            let s = openat(
                sp,
                sn,
                OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
                Mode::empty(),
            )?;
            let d = openat(
                dp,
                dn,
                OFlags::WRONLY | OFlags::CREATE | OFlags::EXCL | OFlags::NOFOLLOW | OFlags::CLOEXEC,
                Mode::from_raw_mode(mode),
            )?;
            std::io::copy(&mut File::from(s), &mut File::from(d))?;
        }
        FileType::Symlink => {
            let t = readlinkat(sp, sn, Vec::new())?;
            symlinkat(t.as_c_str(), dp, dn)?;
        }
        _ => {}
    }
    Ok(())
}

/// Bounded size of the tree under an open directory: (bytes, files,
/// complete). `budget` is the most entries looked at.
///
/// Every step is relative to a held directory fd and never follows a
/// symlink, so the walk stays in the tree it started in, whatever is
/// renamed or replaced while it runs. Symlinks are not counted.
pub fn tree_size(dir: BorrowedFd<'_>, budget: usize) -> (u64, u64, bool) {
    let mut size = TreeSize {
        bytes: 0,
        files: 0,
        left: budget,
    };
    let complete = size.add_dir(dir, 0);
    (size.bytes, size.files, complete)
}

struct TreeSize {
    bytes: u64,
    files: u64,
    left: usize,
}

impl TreeSize {
    /// False when the budget or the depth limit ended the walk early.
    /// What cannot be read (permissions, entries that vanish) is skipped.
    fn add_dir(&mut self, dir: BorrowedFd<'_>, depth: usize) -> bool {
        // "." of the held fd is the same directory, opened for reading:
        // `dir` may be an O_PATH fd, which cannot be listed.
        let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC;
        let Ok(mut entries) = openat(dir, ".", flags, Mode::empty()).and_then(Dir::new) else {
            return true;
        };
        // List first, so that only one fd per level stays open below.
        let mut subdirs = Vec::new();
        while let Some(Ok(e)) = entries.read() {
            let name = e.file_name();
            if matches!(name.to_bytes(), b"." | b"..") {
                continue;
            }
            if self.left == 0 {
                return false;
            }
            self.left -= 1;
            let Ok(st) = statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) else {
                continue;
            };
            match FileType::from_raw_mode(st.st_mode as _) {
                FileType::RegularFile => {
                    self.files += 1;
                    self.bytes += st.st_size as u64;
                }
                FileType::Directory => subdirs.push(name.to_owned()),
                _ => {}
            }
        }
        drop(entries);
        for name in subdirs {
            if depth >= MAX_TREE_DEPTH {
                return false;
            }
            // O_NOFOLLOW: a folder replaced by a link since it was listed
            // is not opened.
            let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            let Ok(sub) = openat(dir, &name, flags, Mode::empty()) else {
                continue;
            };
            if !self.add_dir(sub.as_fd(), depth + 1) {
                return false;
            }
        }
        true
    }
}

/// Recursive delete through file descriptors; never follows symlinks.
pub fn remove_tree(parent: BorrowedFd<'_>, name: &OsStr, depth: usize) -> RpcResult<usize> {
    if depth > MAX_TREE_DEPTH {
        return Err(RpcError::new(
            codes::TOO_LARGE,
            "directory tree is too deep",
        ));
    }
    let st = statat(parent, name, AtFlags::SYMLINK_NOFOLLOW)?;
    if file_kind(&st) != "dir" {
        unlinkat(parent, name, AtFlags::empty())?;
        return Ok(1);
    }
    let d = openat(
        parent,
        name,
        OFlags::RDONLY | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    let mut n = 0;
    loop {
        // Re-read after each batch: deleting while iterating is unreliable.
        let mut batch = Vec::new();
        let mut dir = Dir::read_from(&d)?;
        while let Some(e) = dir.read() {
            let e = e?;
            let b = e.file_name().to_bytes();
            if b != b"." && b != b".." {
                batch.push(OsStr::from_bytes(b).to_os_string());
            }
            if batch.len() >= 4096 {
                break;
            }
        }
        if batch.is_empty() {
            break;
        }
        for child in batch {
            n += remove_tree(d.as_fd(), &child, depth + 1)?;
        }
    }
    unlinkat(parent, name, AtFlags::REMOVEDIR)?;
    Ok(n + 1)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DeleteParams {
    root: String,
    path: String,
    #[serde(default)]
    confirm: bool,
}

fn delete(ctx: &Ctx, p: DeleteParams) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    root.check_writable()?;
    let res = resolve(root, &p.path, false, OFlags::PATH)?;
    let name = res.name()?;
    res.file()?;
    if !p.confirm {
        return Err(RpcError::confirm(&format!("deleting {}", res.rel)));
    }
    let n = remove_tree(res.parent.as_fd(), name, 0)?;
    Ok(json!({"path": res.rel, "removed": n}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchParams {
    root: String,
    #[serde(default)]
    path: String,
    query: String,
    #[serde(default)]
    content: bool,
    #[serde(default)]
    regex: bool,
    #[serde(default)]
    case_sensitive: bool,
    #[serde(default)]
    include_hidden: bool,
    #[serde(default)]
    max_results: Option<usize>,
}

const SEARCH_MAX_FILE: u64 = 2 * 1024 * 1024;
const SEARCH_DEADLINE: Duration = Duration::from_secs(10);
const SEARCH_MAX_VISITED: usize = 100_000;

fn search(ctx: &Ctx, p: SearchParams) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    if p.query.is_empty() || p.query.len() > 1000 {
        return Err(RpcError::bad_request("query must be 1-1000 characters"));
    }
    let base = resolve(root, &p.path, true, OFlags::PATH | OFlags::DIRECTORY)?;
    base.file()?;
    let pattern = if p.regex {
        p.query.clone()
    } else {
        regex::escape(&p.query)
    };
    let re = regex::RegexBuilder::new(&pattern)
        .case_insensitive(!p.case_sensitive)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| RpcError::bad_request(format!("invalid pattern: {e}")))?;
    let max = p.max_results.unwrap_or(200).clamp(1, 2000);
    let start = Instant::now();
    let mut results = Vec::new();
    let mut visited = 0usize;
    let mut stopped = None;

    let walker = ignore::WalkBuilder::new(root.abs(&base.rel))
        .hidden(!p.include_hidden)
        .follow_links(false)
        .git_ignore(true)
        .require_git(false)
        .filter_entry(|e| {
            !matches!(
                e.file_name().to_str(),
                Some(".git" | "node_modules" | "__pycache__")
            )
        })
        .build();
    for entry in walker {
        visited += 1;
        if results.len() >= max {
            stopped = Some("max_results");
            break;
        }
        if visited > SEARCH_MAX_VISITED {
            stopped = Some("max_files");
            break;
        }
        if start.elapsed() > SEARCH_DEADLINE {
            stopped = Some("timeout");
            break;
        }
        let Ok(entry) = entry else { continue };
        let Some(rel) = root.rel_of(entry.path()) else {
            continue;
        };
        if rel.is_empty() {
            continue;
        }
        if !p.content {
            // The walk goes by name, so a match is a candidate: only what is
            // in the root at that path is reported.
            if re.is_match(&entry.file_name().to_string_lossy())
                && let Some(st) = lstat_exact(root, &rel)
            {
                let kind = if file_kind(&st) == "file" {
                    "file"
                } else {
                    "dir"
                };
                results.push(json!({"path": rel, "kind": kind}));
            }
            continue;
        }
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        // Content is read through the confined resolver, so a file swapped
        // for a symlink mid-walk cannot leak data from outside the root.
        let Ok((_, file, st)) = open_regular(root, &rel) else {
            continue;
        };
        if st.st_size as u64 > SEARCH_MAX_FILE {
            continue;
        }
        let mut buf = Vec::new();
        if file.take(SEARCH_MAX_FILE).read_to_end(&mut buf).is_err()
            || buf[..buf.len().min(8000)].contains(&0)
        {
            continue;
        }
        let text = String::from_utf8_lossy(&buf);
        for (i, line) in text.lines().enumerate() {
            if let Some(m) = re.find(line) {
                let preview: String = line.chars().take(240).collect();
                results.push(json!({"path": rel, "line": i + 1, "col": line[..m.start()].chars().count() + 1, "preview": preview}));
                if results.len() >= max {
                    break;
                }
            }
        }
    }
    Ok(json!({"results": results, "visited": visited, "stopped": stopped}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadBegin {
    root: String,
    path: String,
    size: u64,
    #[serde(default)]
    overwrite: bool,
}

fn upload_begin(ctx: &Ctx, p: UploadBegin) -> RpcResult<Reply> {
    let root = ctx.root(&p.root)?;
    root.check_writable()?;
    let res = resolve(root, &p.path, true, OFlags::PATH)?;
    let name = res.name()?.to_os_string();
    check_name(&name.to_string_lossy())?;
    if res.exists() && !p.overwrite {
        return Err(RpcError::new(
            codes::ALREADY_EXISTS,
            format!("{} already exists", res.rel),
        ));
    }
    let vfs = fstatvfs(&res.parent)?;
    let free = vfs.f_bavail * vfs.f_frsize;
    if p.size.saturating_add(64 << 20) > free {
        return Err(RpcError::new(
            codes::TOO_LARGE,
            format!("not enough disk space: {} bytes free", free),
        ));
    }
    let mut ups = ctx.fs.uploads.lock().unwrap();
    if ups.len() >= MAX_UPLOADS {
        return Err(RpcError::new(codes::BUSY, "too many concurrent uploads"));
    }
    let (tmp, file) = create_tmp(res.parent.as_fd(), &name, 0o644)?;
    let id = ctx.fs.next_upload.fetch_add(1, Ordering::Relaxed);
    ups.insert(
        id,
        Upload {
            root: root.id.clone(),
            parent: res.parent,
            tmp,
            name,
            rel: res.rel.clone(),
            size: p.size,
            written: 0,
            file,
            overwrite: p.overwrite,
            last: Instant::now(),
        },
    );
    Ok(json!({"upload_id": id, "chunk_size": 1 << 20, "path": res.rel}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadChunk {
    upload_id: u64,
    offset: u64,
}

fn upload_chunk(ctx: &Ctx, p: UploadChunk, att: Vec<u8>) -> RpcResult<Reply> {
    let mut ups = ctx.fs.uploads.lock().unwrap();
    let u = ups
        .get_mut(&p.upload_id)
        .ok_or_else(|| RpcError::not_found("unknown upload"))?;
    if p.offset != u.written {
        return Err(RpcError::bad_request(format!(
            "expected offset {}, got {}",
            u.written, p.offset
        )));
    }
    if u.written + att.len() as u64 > u.size {
        return Err(RpcError::bad_request("upload exceeds declared size"));
    }
    u.file.seek(SeekFrom::Start(p.offset))?;
    u.file.write_all(&att)?;
    u.written += att.len() as u64;
    u.last = Instant::now();
    Ok(json!({"written": u.written}).into())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadId {
    upload_id: u64,
}

fn upload_finish(ctx: &Ctx, p: UploadId) -> RpcResult<Reply> {
    let u = ctx
        .fs
        .uploads
        .lock()
        .unwrap()
        .remove(&p.upload_id)
        .ok_or_else(|| RpcError::not_found("unknown upload"))?;
    let fail = |e: RpcError| {
        let _ = unlinkat(&u.parent, &u.tmp, AtFlags::empty());
        e
    };
    if u.written != u.size {
        return Err(fail(RpcError::bad_request(format!(
            "upload incomplete: {} of {} bytes",
            u.written, u.size
        ))));
    }
    u.file.sync_all().map_err(|e| fail(e.into()))?;
    let flags = if u.overwrite {
        RenameFlags::empty()
    } else {
        RenameFlags::NOREPLACE
    };
    renameat_with(&u.parent, &u.tmp, &u.parent, &u.name, flags).map_err(|e| {
        fail(if e == Errno::EXIST {
            RpcError::new(codes::ALREADY_EXISTS, format!("{} already exists", u.rel))
        } else {
            e.into()
        })
    })?;
    let st = fstat(&u.file)?;
    Ok(json!({"root": u.root, "path": u.rel, "size": u.written, "revision": revision(&st)}).into())
}

fn upload_cancel(ctx: &Ctx, p: UploadId) -> RpcResult<Reply> {
    if let Some(u) = ctx.fs.uploads.lock().unwrap().remove(&p.upload_id) {
        let _ = unlinkat(&u.parent, &u.tmp, AtFlags::empty());
    }
    Ok(json!({}).into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::RootConfig;

    fn root(dir: &std::path::Path) -> Root {
        Root::open(&RootConfig {
            id: "w".into(),
            path: dir.into(),
            writable: true,
            label: None,
        })
        .unwrap()
    }

    #[test]
    fn atomic_write_detects_conflicts() {
        let t = tempfile::tempdir().unwrap();
        let r = root(t.path());
        let w = write_atomic(&r, "a.txt", b"one", None, false, false).unwrap();
        // Writing again without a revision must not clobber.
        let e = write_atomic(&r, "a.txt", b"two", None, false, false)
            .err()
            .unwrap();
        assert_eq!(e.code, codes::CONFLICT);
        let w2 = write_atomic(&r, "a.txt", b"two", Some(&w.revision), false, false).unwrap();
        assert_ne!(w.revision, w2.revision);
        // An external modification (e.g. a coding agent) invalidates the revision.
        std::fs::write(t.path().join("a.txt"), "agent").unwrap();
        let e = write_atomic(&r, "a.txt", b"three", Some(&w2.revision), false, false)
            .err()
            .unwrap();
        assert_eq!(e.code, codes::CONFLICT);
        assert_eq!(
            std::fs::read_to_string(t.path().join("a.txt")).unwrap(),
            "agent"
        );
        write_atomic(&r, "a.txt", b"forced", None, true, false).unwrap();
        assert_eq!(
            std::fs::read_to_string(t.path().join("a.txt")).unwrap(),
            "forced"
        );
        // No temp files are left behind.
        let left: Vec<_> = std::fs::read_dir(t.path())
            .unwrap()
            .map(|e| e.unwrap().file_name())
            .collect();
        assert_eq!(left.len(), 1, "{left:?}");
    }

    #[test]
    fn atomic_write_preserves_mode_and_writes_through_links() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let r = root(t.path());
        std::fs::write(t.path().join("x.sh"), "#!/bin/sh").unwrap();
        std::fs::set_permissions(
            t.path().join("x.sh"),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
        std::os::unix::fs::symlink("x.sh", t.path().join("link")).unwrap();
        let st = rustix::fs::stat(t.path().join("x.sh")).unwrap();
        let w = write_atomic(&r, "link", b"echo hi", Some(&revision(&st)), false, false).unwrap();
        assert_eq!(w.rel, "x.sh");
        let meta = std::fs::metadata(t.path().join("x.sh")).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o755);
        assert!(
            std::fs::symlink_metadata(t.path().join("link"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
    }

    #[test]
    fn remove_tree_does_not_follow_links() {
        let t = tempfile::tempdir().unwrap();
        let ws = t.path().join("ws");
        let keep = t.path().join("keep");
        std::fs::create_dir_all(ws.join("d/e")).unwrap();
        std::fs::create_dir_all(&keep).unwrap();
        std::fs::write(keep.join("precious"), "x").unwrap();
        std::os::unix::fs::symlink(&keep, ws.join("d/e/link")).unwrap();
        let r = root(&ws);
        let res = resolve(&r, "d", false, OFlags::PATH).unwrap();
        remove_tree(res.parent.as_fd(), res.name().unwrap(), 0).unwrap();
        assert!(!ws.join("d").exists());
        assert!(keep.join("precious").exists());
    }

    #[test]
    fn tree_size_counts_files_and_never_follows_links() {
        let t = tempfile::tempdir().unwrap();
        let (ws, out) = (t.path().join("ws"), t.path().join("out"));
        std::fs::create_dir_all(ws.join("d/sub/deep")).unwrap();
        std::fs::create_dir_all(out.join("sub")).unwrap();
        std::fs::write(ws.join("d/a"), "12345").unwrap();
        std::fs::write(ws.join("d/sub/b"), "123").unwrap();
        std::fs::write(ws.join("d/sub/deep/c"), "1").unwrap();
        std::fs::write(out.join("big"), [0u8; 4096]).unwrap();
        std::fs::write(out.join("sub/big"), [0u8; 4096]).unwrap();
        // Links out of the root, to a folder and to a file, are not counted.
        std::os::unix::fs::symlink(&out, ws.join("d/dirlink")).unwrap();
        std::os::unix::fs::symlink(out.join("big"), ws.join("d/sub/filelink")).unwrap();
        let r = root(&ws);
        let open = || resolve(&r, "d", true, OFlags::PATH).unwrap();
        assert_eq!(
            tree_size(open().file().unwrap().as_fd(), 1000),
            (9, 3, true)
        );
        // The budget counts every entry looked at: 7 here.
        assert_eq!(tree_size(open().file().unwrap().as_fd(), 7), (9, 3, true));
        let (_, files, complete) = tree_size(open().file().unwrap().as_fd(), 6);
        assert!(!complete && files <= 3);
        assert_eq!(tree_size(open().file().unwrap().as_fd(), 0), (0, 0, false));
    }

    #[test]
    fn tree_size_keeps_to_the_folder_it_was_given() {
        // What a racing program does between validation and the walk: the
        // name now leads out of the root, and so does a name inside the tree.
        let t = tempfile::tempdir().unwrap();
        let (ws, out) = (t.path().join("ws"), t.path().join("out"));
        std::fs::create_dir_all(ws.join("d/sub")).unwrap();
        std::fs::create_dir_all(out.join("sub")).unwrap();
        std::fs::write(ws.join("d/a"), "12345").unwrap();
        std::fs::write(ws.join("d/sub/b"), "123").unwrap();
        std::fs::write(out.join("big"), [0u8; 4096]).unwrap();
        std::fs::write(out.join("sub/big"), [0u8; 4096]).unwrap();
        let r = root(&ws);
        let validated = resolve(&r, "d", true, OFlags::PATH).unwrap();
        assert_eq!(validated.rel, "d");

        std::fs::rename(ws.join("d"), ws.join("moved")).unwrap();
        std::os::unix::fs::symlink(&out, ws.join("d")).unwrap();
        // By name, "d" is now the folder outside the root.
        assert!(ws.join("d/big").exists());
        assert_eq!(
            tree_size(validated.file().unwrap().as_fd(), 1000),
            (8, 2, true)
        );

        std::fs::rename(ws.join("moved/sub"), ws.join("moved/was-sub")).unwrap();
        std::os::unix::fs::symlink(out.join("sub"), ws.join("moved/sub")).unwrap();
        assert!(ws.join("moved/sub/big").exists());
        assert_eq!(
            tree_size(validated.file().unwrap().as_fd(), 1000),
            (8, 2, true)
        );
    }

    #[test]
    fn tree_size_stops_at_the_depth_limit() {
        let t = tempfile::tempdir().unwrap();
        let mut deep = t.path().join("d");
        for _ in 0..MAX_TREE_DEPTH + 1 {
            deep.push("x");
        }
        std::fs::create_dir_all(&deep).unwrap();
        std::fs::write(t.path().join("d/top"), "1").unwrap();
        std::fs::write(deep.join("bottom"), "1").unwrap();
        let r = root(t.path());
        let d = resolve(&r, "d", true, OFlags::PATH).unwrap();
        assert_eq!(tree_size(d.file().unwrap().as_fd(), 100_000), (1, 1, false));
        // One level less fits.
        let d = resolve(&r, "d/x", true, OFlags::PATH).unwrap();
        assert_eq!(tree_size(d.file().unwrap().as_fd(), 100_000), (1, 1, true));
    }

    #[test]
    fn copy_tree_copies_links_as_links() {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(t.path().join("src/sub")).unwrap();
        std::fs::write(t.path().join("src/sub/f"), "data").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", t.path().join("src/l")).unwrap();
        let r = root(t.path());
        let s = resolve(&r, "src", false, OFlags::PATH).unwrap();
        let d = resolve(&r, "dst", false, OFlags::PATH).unwrap();
        let mut n = 0;
        copy_tree(
            s.parent.as_fd(),
            s.name().unwrap(),
            d.parent.as_fd(),
            d.name().unwrap(),
            &mut n,
            0,
        )
        .unwrap();
        assert_eq!(
            std::fs::read_to_string(t.path().join("dst/sub/f")).unwrap(),
            "data"
        );
        assert!(
            std::fs::symlink_metadata(t.path().join("dst/l"))
                .unwrap()
                .file_type()
                .is_symlink()
        );
        // ...and reading through the copied link is still confined.
        assert!(resolve(&r, "dst/l", true, OFlags::RDONLY).is_err());
    }

    #[test]
    fn read_only_root_refuses_writes() {
        let t = tempfile::tempdir().unwrap();
        let r = Root::open(&RootConfig {
            id: "in".into(),
            path: t.path().into(),
            writable: false,
            label: None,
        })
        .unwrap();
        assert_eq!(
            write_atomic(&r, "x", b"y", None, false, false)
                .err()
                .unwrap()
                .code,
            codes::READ_ONLY
        );
    }

    #[test]
    fn mkdirs_creates_nested() {
        let t = tempfile::tempdir().unwrap();
        let r = root(t.path());
        mkdirs(&r, "a/b/c").unwrap();
        mkdirs(&r, "a/b/c").unwrap();
        assert!(t.path().join("a/b/c").is_dir());
        std::fs::write(t.path().join("a/file"), "").unwrap();
        assert!(mkdirs(&r, "a/file/x").is_err());
    }
}
