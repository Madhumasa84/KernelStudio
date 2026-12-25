//! Path confinement: resolving client-supplied paths beneath a workspace root
//! without ever letting a symlink, `..`, or a concurrent rename escape it.
//!
//! Resolution walks one component at a time, each step relative to a held
//! directory file descriptor and opened with `O_NOFOLLOW`. Symlinks are never
//! followed by the kernel; when one is met it is read and its target is
//! resolved by the same walk, so a link can only lead somewhere inside the
//! root. Because every step is anchored to an fd rather than a path string,
//! swapping a directory for a symlink between "check" and "use" cannot
//! redirect the walk (no TOCTOU window on the path itself).
//!
//! Clients never send absolute paths. A path is always `(root id, relative)`
//! and `..` is rejected up front; `..` can only appear inside symlink targets,
//! where it is resolved against the walk's own directory stack and refused if
//! it would climb above the root.

use std::collections::VecDeque;
use std::ffi::{OsStr, OsString};
use std::os::fd::{AsFd, BorrowedFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Path, PathBuf};

use ks_protocol::codes;
use rustix::fs::{FileType, Mode, OFlags, Stat, fstat, openat, readlinkat};
use rustix::io::Errno;

use crate::config::RootConfig;
use crate::error::{RpcError, RpcResult};

pub const MAX_PATH: usize = 4096;
const MAX_NAME: usize = 255;
const MAX_LINKS: usize = 40;

/// A workspace root: a canonical directory plus an `O_PATH` handle to it.
pub struct Root {
    pub id: String,
    pub label: String,
    /// Canonical absolute path, used for display, spawning and watching.
    pub path: PathBuf,
    pub writable: bool,
    fd: OwnedFd,
}

impl Root {
    pub fn open(cfg: &RootConfig) -> std::io::Result<Root> {
        let path = std::fs::canonicalize(&cfg.path)?;
        let fd = rustix::fs::open(
            &path,
            OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        Ok(Root {
            id: cfg.id.clone(),
            label: cfg.label.clone().unwrap_or_else(|| cfg.id.clone()),
            path,
            writable: cfg.writable,
            fd,
        })
    }

    pub fn fd(&self) -> BorrowedFd<'_> {
        self.fd.as_fd()
    }

    /// Error unless mutations are allowed under this root.
    pub fn check_writable(&self) -> RpcResult<()> {
        if self.writable {
            Ok(())
        } else {
            Err(
                RpcError::new(codes::READ_ONLY, format!("'{}' is read-only", self.label))
                    .hint("Copy the file into a writable workspace root to modify it."),
            )
        }
    }

    /// Absolute path of a canonical relative path under this root.
    pub fn abs(&self, rel: &str) -> PathBuf {
        if rel.is_empty() {
            self.path.clone()
        } else {
            self.path.join(rel)
        }
    }

    /// Map an absolute path back to a relative one, if it lies under the root.
    pub fn rel_of(&self, abs: &Path) -> Option<String> {
        abs.strip_prefix(&self.path)
            .ok()
            .map(|p| p.to_string_lossy().into_owned())
    }
}

fn outside(msg: &str) -> RpcError {
    RpcError::new(codes::OUTSIDE_WORKSPACE, msg.to_string())
        .hint("KernelStudio only operates inside the configured workspace roots.")
}

/// Validate a single file name supplied by a client (rename, create).
pub fn check_name(name: &str) -> RpcResult<()> {
    if name.is_empty() || name == "." || name == ".." || name.contains('/') || name.contains('\0') {
        return Err(RpcError::bad_request(format!("invalid file name {name:?}")));
    }
    if name.len() > MAX_NAME {
        return Err(RpcError::bad_request("file name is too long"));
    }
    Ok(())
}

/// Split a client-supplied relative path into components, rejecting anything
/// that is absolute, contains `..` or NUL, or exceeds length limits.
pub fn components(rel: &str) -> RpcResult<Vec<OsString>> {
    if rel.len() > MAX_PATH {
        return Err(RpcError::bad_request("path is too long"));
    }
    if rel.contains('\0') {
        return Err(RpcError::bad_request("path contains a NUL byte"));
    }
    if rel.starts_with('/') {
        return Err(outside(
            "absolute paths are not accepted; send a path relative to a workspace root",
        ));
    }
    let mut out = Vec::new();
    for c in rel.split('/') {
        match c {
            "" | "." => continue,
            ".." => return Err(outside("'..' is not allowed in paths")),
            c if c.len() > MAX_NAME => {
                return Err(RpcError::bad_request("path component is too long"));
            }
            c => out.push(OsString::from(c)),
        }
    }
    Ok(out)
}

/// Result of resolving a path beneath a root.
pub struct Resolved {
    /// `O_PATH` handle to the directory that contains the final component.
    /// For the root itself, this is the root.
    pub parent: OwnedFd,
    /// Final component, or `None` when the path is the root itself.
    pub name: Option<OsString>,
    /// The final object opened with the requested flags, or `None` if it does
    /// not exist (only possible for the last component).
    pub file: Option<OwnedFd>,
    /// Canonical path relative to the root after resolving symlinks.
    pub rel: String,
}

impl Resolved {
    pub fn exists(&self) -> bool {
        self.file.is_some()
    }

    /// The final name, or an error if the path is the root itself.
    pub fn name(&self) -> RpcResult<&OsStr> {
        self.name
            .as_deref()
            .ok_or_else(|| RpcError::bad_request("this operation cannot target a workspace root"))
    }

    pub fn file(&self) -> RpcResult<&OwnedFd> {
        self.file
            .as_ref()
            .ok_or_else(|| RpcError::not_found(format!("{} does not exist", self.rel)))
    }
}

fn join_rel(stack: &[(OwnedFd, OsString)], last: Option<&OsStr>) -> String {
    let mut p = PathBuf::new();
    for (_, n) in stack {
        p.push(n);
    }
    if let Some(n) = last {
        p.push(n);
    }
    p.to_string_lossy().into_owned()
}

fn is_symlink(st: &Stat) -> bool {
    FileType::from_raw_mode(st.st_mode as _) == FileType::Symlink
}

/// Resolve `rel` beneath `root`.
///
/// * `follow` — whether a symlink in the *final* position is followed.
///   Intermediate symlinks are always followed (within the root).
/// * `flags` — how to open the final object. `O_NOFOLLOW` and `O_CLOEXEC`
///   are always added. Use `OFlags::PATH` for metadata-only access.
///
/// A missing final component is not an error (`file` is `None`) so callers
/// can create it; a missing intermediate directory is `not_found`.
pub fn resolve(root: &Root, rel: &str, follow: bool, flags: OFlags) -> RpcResult<Resolved> {
    let mut queue: VecDeque<OsString> = components(rel)?.into();
    let mut stack: Vec<(OwnedFd, OsString)> = Vec::new();
    let mut links = 0usize;

    loop {
        let Some(c) = queue.pop_front() else {
            // Path ended on a directory already on the stack (or the root),
            // e.g. an empty path or a symlink target ending in "..".
            return finish_dir(root, stack, flags);
        };
        if c.is_empty() || c == "." {
            continue;
        }
        if c == ".." {
            // Only reachable from symlink targets; components() rejects it.
            if stack.pop().is_none() {
                return Err(outside("a symlink points outside the workspace root"));
            }
            continue;
        }
        let cur = match stack.last() {
            Some((fd, _)) => fd.as_fd(),
            None => root.fd(),
        };
        let last = queue.is_empty();

        if last {
            let open_flags = flags | OFlags::NOFOLLOW | OFlags::CLOEXEC;
            match openat(cur, &c, open_flags, Mode::empty()) {
                Ok(fd) => {
                    if flags.contains(OFlags::PATH) && follow && is_symlink(&fstat(&fd)?) {
                        {
                            let t = readlinkat(cur, &c, Vec::new())?;
                            expand_link(root, t.as_bytes(), &mut queue, &mut stack, &mut links)?
                        };
                        continue;
                    }
                    let rel = join_rel(&stack, Some(&c));
                    return Ok(Resolved {
                        parent: cur.try_clone_to_owned()?,
                        name: Some(c),
                        file: Some(fd),
                        rel,
                    });
                }
                Err(Errno::NOENT) => {
                    let rel = join_rel(&stack, Some(&c));
                    return Ok(Resolved {
                        parent: cur.try_clone_to_owned()?,
                        name: Some(c),
                        file: None,
                        rel,
                    });
                }
                // O_NOFOLLOW on a symlink: ELOOP without O_PATH, and ENOTDIR
                // with O_DIRECTORY, which a file gets as well.
                Err(e @ (Errno::LOOP | Errno::NOTDIR)) => {
                    let Ok(t) = readlinkat(cur, &c, Vec::new()) else {
                        return Err(e.into());
                    };
                    if !follow {
                        return Err(RpcError::bad_request(format!(
                            "{} is a symbolic link",
                            join_rel(&stack, Some(&c))
                        )));
                    }
                    expand_link(root, t.as_bytes(), &mut queue, &mut stack, &mut links)?;
                    continue;
                }
                Err(e) => return Err(e.into()),
            }
        }

        match openat(
            cur,
            &c,
            OFlags::PATH | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        ) {
            Ok(fd) => {
                let st = fstat(&fd)?;
                match FileType::from_raw_mode(st.st_mode as _) {
                    FileType::Directory => stack.push((fd, c)),
                    FileType::Symlink => {
                        let t = readlinkat(cur, &c, Vec::new())?;
                        expand_link(root, t.as_bytes(), &mut queue, &mut stack, &mut links)?
                    }
                    _ => {
                        return Err(RpcError::bad_request(format!(
                            "{} is not a directory",
                            join_rel(&stack, Some(&c))
                        )));
                    }
                }
            }
            Err(Errno::NOENT) => {
                return Err(RpcError::not_found(format!(
                    "{} does not exist",
                    join_rel(&stack, Some(&c))
                )));
            }
            Err(e) => return Err(e.into()),
        }
    }
}

fn finish_dir(
    root: &Root,
    mut stack: Vec<(OwnedFd, OsString)>,
    flags: OFlags,
) -> RpcResult<Resolved> {
    let reopen = |dirfd: BorrowedFd<'_>| -> RpcResult<OwnedFd> {
        Ok(openat(dirfd, ".", flags | OFlags::CLOEXEC, Mode::empty())?)
    };
    match stack.pop() {
        None => {
            let file = reopen(root.fd())?;
            Ok(Resolved {
                parent: root.fd().try_clone_to_owned()?,
                name: None,
                file: Some(file),
                rel: String::new(),
            })
        }
        Some((fd, name)) => {
            let file = reopen(fd.as_fd())?;
            let parent = match stack.last() {
                Some((p, _)) => p.try_clone()?,
                None => root.fd().try_clone_to_owned()?,
            };
            let rel = join_rel(&stack, Some(&name));
            Ok(Resolved {
                parent,
                name: Some(name),
                file: Some(file),
                rel,
            })
        }
    }
}

/// What is at `rel`, without following a final symlink: `None` unless it
/// exists in the root at exactly that path, with no link on the way.
///
/// For the entries of a walk that goes by name (the `ignore` crate). Such a
/// walk follows whatever a folder's name has become since the path was
/// resolved, so its entries are candidates, and nothing about one is
/// reported before this has found it.
pub fn lstat_exact(root: &Root, rel: &str) -> Option<Stat> {
    let res = resolve(root, rel, false, OFlags::PATH).ok()?;
    if res.rel != rel {
        return None;
    }
    fstat(res.file.as_ref()?).ok()
}

/// Replace a symlink component with its target's components (`bytes`).
fn expand_link(
    root: &Root,
    bytes: &[u8],
    queue: &mut VecDeque<OsString>,
    stack: &mut Vec<(OwnedFd, OsString)>,
    links: &mut usize,
) -> RpcResult<()> {
    *links += 1;
    if *links > MAX_LINKS {
        return Err(RpcError::bad_request("too many levels of symbolic links"));
    }
    let rest: &[u8] = if bytes.starts_with(b"/") {
        // Absolute links are honoured only when they point inside this root.
        let tpath = Path::new(OsStr::from_bytes(bytes));
        match tpath.strip_prefix(&root.path) {
            Ok(r) => {
                stack.clear();
                r.as_os_str().as_bytes()
            }
            Err(_) => return Err(outside("a symlink points outside the workspace root")),
        }
    } else {
        bytes
    };
    for c in rest.split(|b| *b == b'/').rev() {
        queue.push_front(OsStr::from_bytes(c).to_os_string());
    }
    Ok(())
}

/// A stable token that changes whenever a file is replaced or modified:
/// inode (atomic replacement), size, and ctime (which userspace cannot set).
pub fn revision(st: &Stat) -> String {
    format!(
        "{:x}-{:x}-{:x}.{:x}",
        { st.st_ino },
        st.st_size as u64,
        { st.st_ctime },
        { st.st_ctime_nsec }
    )
}

pub fn file_kind(st: &Stat) -> &'static str {
    match FileType::from_raw_mode(st.st_mode as _) {
        FileType::RegularFile => "file",
        FileType::Directory => "dir",
        FileType::Symlink => "symlink",
        _ => "other",
    }
}

pub fn mtime_ms(st: &Stat) -> i64 {
    st.st_mtime * 1000 + st.st_mtime_nsec as i64 / 1_000_000
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn root(dir: &Path, writable: bool) -> Root {
        Root::open(&RootConfig {
            id: "w".into(),
            path: dir.into(),
            writable,
            label: None,
        })
        .unwrap()
    }

    #[test]
    fn rejects_traversal_and_absolute() {
        for bad in ["..", "a/../b", "/etc/passwd", "a/\0b", "../../etc"] {
            assert!(components(bad).is_err(), "{bad:?}");
        }
        assert_eq!(
            components("./a//b/").unwrap(),
            vec![OsString::from("a"), OsString::from("b")]
        );
    }

    #[test]
    fn resolves_plain_and_missing() {
        let t = tempfile::tempdir().unwrap();
        std::fs::create_dir(t.path().join("d")).unwrap();
        std::fs::write(t.path().join("d/f.txt"), "x").unwrap();
        let r = root(t.path(), true);
        let res = resolve(&r, "d/f.txt", true, OFlags::RDONLY).unwrap();
        assert!(res.exists());
        assert_eq!(res.rel, "d/f.txt");
        let res = resolve(&r, "d/new.txt", true, OFlags::PATH).unwrap();
        assert!(!res.exists());
        assert!(
            matches!(resolve(&r, "nope/x", true, OFlags::PATH), Err(e) if e.code == codes::NOT_FOUND)
        );
        let res = resolve(&r, "", true, OFlags::PATH).unwrap();
        assert!(res.name.is_none());
    }

    #[test]
    fn symlink_escape_is_refused() {
        let t = tempfile::tempdir().unwrap();
        let ws = t.path().join("ws");
        std::fs::create_dir(&ws).unwrap();
        std::fs::write(t.path().join("secret"), "s").unwrap();
        symlink("../secret", ws.join("rel")).unwrap();
        symlink(t.path().join("secret"), ws.join("abs")).unwrap();
        symlink("/", ws.join("rootlink")).unwrap();
        std::fs::create_dir(ws.join("sub")).unwrap();
        symlink("../../", ws.join("sub/up")).unwrap();
        let r = root(&ws, true);
        for p in ["rel", "abs", "rootlink/etc/passwd", "sub/up/secret"] {
            let e = resolve(&r, p, true, OFlags::RDONLY)
                .err()
                .unwrap_or_else(|| panic!("{p} escaped"));
            assert_eq!(e.code, codes::OUTSIDE_WORKSPACE, "{p}");
        }
        // The same for a link asked for as a folder.
        for p in ["rootlink", "sub/up"] {
            let e = resolve(&r, p, true, OFlags::PATH | OFlags::DIRECTORY)
                .err()
                .unwrap_or_else(|| panic!("{p} escaped"));
            assert_eq!(e.code, codes::OUTSIDE_WORKSPACE, "{p}");
        }
    }

    #[test]
    fn symlinks_inside_root_work() {
        let t = tempfile::tempdir().unwrap();
        let ws = t.path().canonicalize().unwrap();
        std::fs::create_dir(ws.join("real")).unwrap();
        std::fs::write(ws.join("real/f"), "x").unwrap();
        symlink("real", ws.join("alias")).unwrap();
        symlink(ws.join("real/f"), ws.join("absf")).unwrap();
        symlink("real/../real/f", ws.join("dotdot")).unwrap();
        let r = root(&ws, true);
        assert_eq!(
            resolve(&r, "alias/f", true, OFlags::RDONLY).unwrap().rel,
            "real/f"
        );
        assert_eq!(
            resolve(&r, "absf", true, OFlags::RDONLY).unwrap().rel,
            "real/f"
        );
        assert_eq!(
            resolve(&r, "dotdot", true, OFlags::RDONLY).unwrap().rel,
            "real/f"
        );
        // Not following the final link gives the link itself.
        let link = resolve(&r, "alias", false, OFlags::PATH).unwrap();
        assert_eq!(link.rel, "alias");
        assert!(is_symlink(&fstat(link.file.as_ref().unwrap()).unwrap()));
        // A link to a folder, asked for as a folder, is that folder.
        for flags in [OFlags::PATH, OFlags::RDONLY] {
            let dir = resolve(&r, "alias", true, flags | OFlags::DIRECTORY).unwrap();
            assert_eq!(dir.rel, "real");
            assert!(dir.exists());
        }
        let e = resolve(&r, "alias", false, OFlags::PATH | OFlags::DIRECTORY)
            .err()
            .expect("a link was opened without following it");
        assert!(e.message.contains("symbolic link"), "{}", e.message);
        // A file is still not a folder, whether named or linked to.
        for p in ["real/f", "absf"] {
            let e = resolve(&r, p, true, OFlags::PATH | OFlags::DIRECTORY)
                .err()
                .unwrap_or_else(|| panic!("{p} opened as a folder"));
            assert_eq!(e.code, codes::BAD_REQUEST, "{p}");
        }
    }

    #[test]
    fn lstat_exact_needs_the_entry_at_that_very_path() {
        let t = tempfile::tempdir().unwrap();
        let ws = t.path().join("ws");
        std::fs::create_dir_all(ws.join("real/sub")).unwrap();
        std::fs::create_dir_all(t.path().join("out")).unwrap();
        std::fs::write(ws.join("real/f"), "12345").unwrap();
        std::fs::write(t.path().join("out/f"), "outside").unwrap();
        symlink("real", ws.join("alias")).unwrap();
        symlink(t.path().join("out"), ws.join("escape")).unwrap();
        let r = root(&ws, true);
        let kind = |p: &str| lstat_exact(&r, p).map(|st| (file_kind(&st), st.st_size));
        assert_eq!(kind("real/f"), Some(("file", 5)));
        assert_eq!(kind("real/sub").map(|k| k.0), Some("dir"));
        assert_eq!(kind("").map(|k| k.0), Some("dir"));
        // A link is itself, and is not a way to what is behind it.
        assert_eq!(kind("alias").map(|k| k.0), Some("symlink"));
        assert_eq!(kind("escape").map(|k| k.0), Some("symlink"));
        for p in [
            "alias/f",
            "escape/f",
            "real/missing",
            "missing/f",
            "../out/f",
        ] {
            assert!(kind(p).is_none(), "{p}");
        }
    }

    #[test]
    fn symlink_loops_terminate() {
        let t = tempfile::tempdir().unwrap();
        symlink("b", t.path().join("a")).unwrap();
        symlink("a", t.path().join("b")).unwrap();
        let r = root(t.path(), true);
        assert!(resolve(&r, "a", true, OFlags::RDONLY).is_err());
    }

    #[test]
    fn fifo_open_does_not_block() {
        let t = tempfile::tempdir().unwrap();
        let p = t.path().join("fifo");
        let c = std::ffi::CString::new(p.as_os_str().as_bytes()).unwrap();
        rustix::fs::mknodat(
            rustix::fs::CWD,
            c.as_c_str(),
            FileType::Fifo,
            Mode::from_raw_mode(0o600),
            0,
        )
        .unwrap();
        let r = root(t.path(), true);
        // Readers open with O_NONBLOCK, so a FIFO with no writer returns at once.
        let res = resolve(&r, "fifo", true, OFlags::RDONLY | OFlags::NONBLOCK).unwrap();
        assert_eq!(file_kind(&fstat(res.file.unwrap()).unwrap()), "other");
    }

    #[test]
    fn swapped_directory_cannot_redirect() {
        // Simulate the classic race: after a client checks "d", it is replaced
        // by a symlink to outside. Resolution is per-call and fd-anchored, so
        // the next call refuses instead of following.
        let t = tempfile::tempdir().unwrap();
        let ws = t.path().join("ws");
        std::fs::create_dir_all(ws.join("d")).unwrap();
        std::fs::write(t.path().join("outside.txt"), "o").unwrap();
        let r = root(&ws, true);
        assert!(
            resolve(&r, "d/outside.txt", true, OFlags::RDONLY)
                .unwrap()
                .file
                .is_none()
        );
        std::fs::remove_dir(ws.join("d")).unwrap();
        symlink(t.path(), ws.join("d")).unwrap();
        let e = resolve(&r, "d/outside.txt", true, OFlags::RDONLY)
            .err()
            .unwrap();
        assert_eq!(e.code, codes::OUTSIDE_WORKSPACE);
    }
}
