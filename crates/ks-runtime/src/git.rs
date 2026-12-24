//! Git integration through the installed `git` CLI.
//!
//! Why the CLI rather than gix or git2: it preserves the user's credential
//! helpers, SSH configuration, `gh auth`, hooks and worktree semantics
//! exactly; gix cannot push; git2 adds libgit2 + OpenSSL to the wheel. Git
//! is present on every supported notebook platform.
//!
//! Safety rules for every invocation:
//! * argv only, never a shell; user values go after `--` or are validated;
//! * `GIT_LITERAL_PATHSPECS=1` so paths cannot carry pathspec magic;
//! * read-only calls disable `core.fsmonitor`, external diff drivers and
//!   textconv, which a repository's own config could otherwise use to run
//!   programs when the IDE merely refreshes status;
//! * `GIT_TERMINAL_PROMPT=0` and `GIT_OPTIONAL_LOCKS=0` so background calls
//!   never block on a prompt or contend with an agent's index lock;
//! * remote operations (clone, pull, push, fetch) need explicit confirmation
//!   and run in a visible terminal, where credential prompts work normally.
//!   Nothing is ever pushed automatically.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ks_protocol::codes;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::fs::confine::resolve;
use crate::server::{Ctx, PathRef, Reply, params, unknown};
use crate::term::{self, SpawnSpec, dir_path};
use crate::util::{self, Captured};

const LOCAL_TIMEOUT: Duration = Duration::from_secs(30);
const MAX_OUT: usize = 8 * 1024 * 1024;

fn git_cmd(dir: &Path, read_only: bool) -> tokio::process::Command {
    let mut c = util::command("git");
    c.current_dir(dir)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_LITERAL_PATHSPECS", "1")
        .env("GIT_PAGER", "cat")
        .env("GIT_EDITOR", "true")
        .env("LC_ALL", "C");
    c.args(["-c", "core.quotepath=false", "-c", "color.ui=false"]);
    if read_only {
        c.args([
            "-c",
            "core.fsmonitor=false",
            "-c",
            "core.untrackedCache=false",
        ]);
    }
    c
}

async fn git(
    dir: &Path,
    read_only: bool,
    args: &[&str],
    stdin: Option<Vec<u8>>,
) -> RpcResult<Captured> {
    let mut c = git_cmd(dir, read_only);
    c.args(args);
    util::run(c, LOCAL_TIMEOUT, MAX_OUT, stdin)
        .await
        .map_err(|e| {
            if e.code == codes::UNSUPPORTED {
                e.hint("Install git to use version control features.")
            } else {
                e
            }
        })
}

fn failed(what: &str, c: &Captured) -> RpcError {
    let err = c.stderr_str();
    let lower = err.to_lowercase();
    let mut e = RpcError::new(codes::COMMAND_FAILED, format!("git {what} failed: {err}"));
    if lower.contains("not a git repository") {
        e = RpcError::new(codes::NOT_FOUND, "not a git repository")
            .hint("Initialize a repository first.");
    } else if lower.contains("please tell me who you are")
        || lower.contains("author identity unknown")
    {
        e = e
            .hint("Set your name and email for this repository, then commit again.")
            .details(json!({"needs_identity": true}));
    } else if lower.contains("dubious ownership") {
        e = e.hint("The repository is owned by another user. If you trust it, run `git config --global --add safe.directory <path>` in a terminal.");
    }
    e
}

async fn ok(
    dir: &Path,
    read_only: bool,
    what: &str,
    args: &[&str],
    stdin: Option<Vec<u8>>,
) -> RpcResult<Captured> {
    let c = git(dir, read_only, args, stdin).await?;
    if c.ok() { Ok(c) } else { Err(failed(what, &c)) }
}

/// Reject values that could be parsed as options or carry control chars.
fn check_arg(kind: &str, v: &str, max: usize) -> RpcResult<()> {
    if v.is_empty() || v.len() > max || v.starts_with('-') || v.chars().any(|c| c.is_control()) {
        return Err(RpcError::bad_request(format!("invalid {kind} {v:?}")));
    }
    Ok(())
}

/// Branch names: lexical checks plus `git check-ref-format --branch`.
async fn check_branch(dir: &Path, name: &str) -> RpcResult<()> {
    check_arg("branch name", name, 200)?;
    if name.chars().any(char::is_whitespace) {
        return Err(RpcError::bad_request("branch names cannot contain spaces"));
    }
    let c = git(dir, true, &["check-ref-format", "--branch", name], None).await?;
    if c.ok() {
        Ok(())
    } else {
        Err(RpcError::bad_request(format!(
            "invalid branch name {name:?}"
        )))
    }
}

/// A revision for `git show`: HEAD-relative or a ref name.
fn check_rev(rev: &str) -> RpcResult<()> {
    check_arg("revision", rev, 200)?;
    if !rev
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "_./~^-@{}:".contains(c))
    {
        return Err(RpcError::bad_request(format!("invalid revision {rev:?}")));
    }
    Ok(())
}

fn check_paths(paths: &[String]) -> RpcResult<()> {
    if paths.is_empty() || paths.len() > 10_000 {
        return Err(RpcError::bad_request("expected 1-10000 paths"));
    }
    for p in paths {
        if p.is_empty() || p.len() > 4096 || p.contains('\0') || p.starts_with('/') {
            return Err(RpcError::bad_request(format!("invalid path {p:?}")));
        }
    }
    Ok(())
}

/// Clone URLs: network transports only. Rejects `ext::`, `fd::`, `file://`,
/// local paths, and anything that looks like an option.
pub fn check_url(u: &str) -> RpcResult<()> {
    check_arg("repository URL", u, 2048)?;
    if u.chars().any(char::is_whitespace) {
        return Err(RpcError::bad_request(
            "repository URL cannot contain spaces",
        ));
    }
    let scheme_ok = ["https://", "http://", "ssh://", "git://"]
        .iter()
        .any(|s| u.starts_with(s));
    let scp = regex::Regex::new(r"^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/~-]+$").unwrap();
    if scheme_ok || scp.is_match(u) {
        Ok(())
    } else {
        Err(RpcError::bad_request(
            "only https://, ssh://, git:// or user@host:path repository URLs are supported",
        ))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Repo {
    root: String,
    #[serde(default)]
    path: String,
}

fn repo_dir(ctx: &Ctx, r: &Repo) -> RpcResult<PathBuf> {
    dir_path(
        ctx,
        &PathRef {
            root: r.root.clone(),
            path: r.path.clone(),
        },
    )
}

/// Parse `git status --porcelain=v2 --branch -z`.
pub fn parse_status(out: &[u8]) -> Value {
    let text = String::from_utf8_lossy(out);
    let mut branch = json!({});
    let mut files = Vec::new();
    let mut fields = text.split('\0').peekable();
    while let Some(rec) = fields.next() {
        if rec.is_empty() {
            continue;
        }
        if let Some(h) = rec.strip_prefix("# ") {
            let (k, v) = h.split_once(' ').unwrap_or((h, ""));
            match k {
                "branch.oid" => branch["oid"] = json!(v),
                "branch.head" => branch["head"] = json!(v),
                "branch.upstream" => branch["upstream"] = json!(v),
                "branch.ab" => {
                    let mut it = v.split_whitespace();
                    branch["ahead"] = json!(
                        it.next()
                            .and_then(|a| a.trim_start_matches('+').parse::<i64>().ok())
                    );
                    branch["behind"] = json!(
                        it.next()
                            .and_then(|b| b.trim_start_matches('-').parse::<i64>().ok())
                    );
                }
                _ => {}
            }
            continue;
        }
        let kind = rec.chars().next().unwrap_or(' ');
        match kind {
            '1' | '2' => {
                let n = if kind == '1' { 8 } else { 9 };
                let parts: Vec<&str> = rec.splitn(n + 1, ' ').collect();
                let xy = parts.get(1).copied().unwrap_or("..");
                let path = parts.get(n).copied().unwrap_or("");
                let mut f = json!({"path": path, "index": &xy[..1], "worktree": &xy[1..2]});
                if kind == '2' {
                    f["orig_path"] = json!(fields.next().unwrap_or(""));
                }
                files.push(f);
            }
            'u' => {
                let parts: Vec<&str> = rec.splitn(11, ' ').collect();
                files.push(json!({"path": parts.get(10).copied().unwrap_or(""), "index": "U", "worktree": "U", "conflict": true}));
            }
            '?' => files
                .push(json!({"path": &rec[2..], "index": "?", "worktree": "?", "untracked": true})),
            '!' => {}
            _ => {}
        }
    }
    json!({"branch": branch, "files": files})
}

/// Parse `git worktree list --porcelain`: blank-line separated records of
/// `key value` lines (`worktree`, `HEAD`, `branch`) and bare flags
/// (`bare`, `detached`, `locked`, `prunable`).
pub fn parse_worktrees(out: &str) -> Vec<Value> {
    out.split("\n\n")
        .filter_map(|rec| {
            let mut w = json!({});
            for line in rec.lines().filter(|l| !l.is_empty()) {
                let (k, v) = line.split_once(' ').unwrap_or((line, ""));
                let key = match k {
                    "worktree" => "path",
                    "HEAD" => "head",
                    other => other,
                };
                w[key] = if v.is_empty() {
                    json!(true)
                } else {
                    json!(v.strip_prefix("refs/heads/").unwrap_or(v))
                };
            }
            w.get("path").is_some().then_some(w)
        })
        .collect()
}

/// The repository's top-level directory. Paths in `git.status` are relative
/// to it, so every path-taking operation runs there too.
async fn toplevel(dir: &Path) -> RpcResult<PathBuf> {
    let c = ok(
        dir,
        true,
        "rev-parse",
        &["rev-parse", "--show-toplevel"],
        None,
    )
    .await?;
    Ok(PathBuf::from(c.stdout_str().trim_end_matches('\n')))
}

async fn status(dir: &Path) -> RpcResult<Value> {
    let top = git(dir, true, &["rev-parse", "--show-toplevel"], None).await?;
    if !top.ok() {
        // Only git's own answer means "no repository" (LC_ALL=C keeps it
        // stable); anything else is an error worth showing, not hiding.
        let err = String::from_utf8_lossy(&top.stderr);
        if err.contains("not a git repository") {
            return Ok(json!({"repo": false}));
        }
        return Err(RpcError::new(codes::COMMAND_FAILED, format!("git rev-parse failed: {}", err.trim()))
            .hint("Check that the folder exists and that git can read it (see `git status` in a terminal)."));
    }
    let toplevel = top.stdout_str().trim().to_string();
    let c = ok(
        dir,
        true,
        "status",
        &[
            "status",
            "--porcelain=v2",
            "--branch",
            "-z",
            "--untracked-files=all",
        ],
        None,
    )
    .await?;
    let mut v = parse_status(&c.stdout);
    let truncated = v["files"]
        .as_array()
        .map(|f| f.len() > 5000)
        .unwrap_or(false);
    if truncated {
        v["files"].as_array_mut().unwrap().truncate(5000);
    }
    v["repo"] = json!(true);
    v["toplevel"] = json!(toplevel);
    v["truncated"] = json!(truncated || c.truncated);
    Ok(v)
}

async fn branches(dir: &Path) -> RpcResult<Value> {
    let fmt = "%(refname)%00%(objectname:short)%00%(upstream:short)%00%(HEAD)%00%(committerdate:unix)%00%(contents:subject)";
    let c = ok(
        dir,
        true,
        "for-each-ref",
        &[
            "for-each-ref",
            &format!("--format={fmt}"),
            "refs/heads",
            "refs/remotes",
        ],
        None,
    )
    .await?;
    let list: Vec<Value> = c
        .stdout_str()
        .lines()
        .filter_map(|l| {
            let f: Vec<&str> = l.split('\0').collect();
            let full = *f.first()?;
            let (remote, name) = if let Some(n) = full.strip_prefix("refs/heads/") {
                (false, n)
            } else {
                (true, full.strip_prefix("refs/remotes/")?)
            };
            if name.ends_with("/HEAD") {
                return None;
            }
            Some(json!({
                "name": name, "remote": remote, "commit": f.get(1), "upstream": f.get(2).filter(|s| !s.is_empty()),
                "current": f.get(3) == Some(&"*"), "time": f.get(4).and_then(|t| t.parse::<i64>().ok()),
                "subject": f.get(5),
            }))
        })
        .collect();
    Ok(json!({"branches": list}))
}

async fn log(dir: &Path, limit: usize) -> RpcResult<Value> {
    let n = format!("--max-count={}", limit.clamp(1, 500));
    let c = git(
        dir,
        true,
        &[
            "log",
            &n,
            "--format=%H%x00%h%x00%an%x00%ae%x00%at%x00%s%x1e",
        ],
        None,
    )
    .await?;
    if !c.ok() {
        // An empty repository has no HEAD yet.
        return Ok(json!({"commits": []}));
    }
    let commits: Vec<Value> = c
        .stdout_str()
        .split('\u{1e}')
        .filter_map(|r| {
            let f: Vec<&str> = r.trim_start_matches('\n').split('\0').collect();
            (f.len() >= 6).then(|| {
                json!({"hash": f[0], "short": f[1], "author": f[2], "email": f[3],
                       "time": f[4].parse::<i64>().ok(), "subject": f[5]})
            })
        })
        .collect();
    Ok(json!({"commits": commits}))
}

/// Create a worktree for a new branch next to the repository, inside the
/// same writable root, and return its absolute path.
pub async fn add_worktree(
    ctx: &Ctx,
    repo: &PathRef,
    branch: &str,
    base: Option<&str>,
) -> RpcResult<PathBuf> {
    ctx.require("git")?;
    let root = ctx.root(&repo.root)?;
    root.check_writable()?;
    let dir = dir_path(ctx, repo)?;
    check_branch(&dir, branch).await?;
    if let Some(b) = base {
        check_rev(b)?;
    }
    let top = ok(
        &dir,
        true,
        "rev-parse",
        &["rev-parse", "--show-toplevel"],
        None,
    )
    .await?
    .stdout_str()
    .trim()
    .to_string();
    let top = PathBuf::from(top);
    let rel_top = root.rel_of(&top).ok_or_else(|| {
        RpcError::new(
            codes::OUTSIDE_WORKSPACE,
            "repository is outside the workspace root",
        )
    })?;
    let name = top
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "repo".into());
    let safe_branch: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    let parent_rel = Path::new(&rel_top)
        .parent()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default();
    let wt_dir_rel = if parent_rel.is_empty() {
        ".ks-worktrees".to_string()
    } else {
        format!("{parent_rel}/.ks-worktrees")
    };
    crate::fs::mkdirs(root, &wt_dir_rel)?;
    let wt_rel = format!("{wt_dir_rel}/{name}-{safe_branch}");
    let probe = resolve(root, &wt_rel, false, rustix::fs::OFlags::PATH)?;
    if probe.exists() {
        return Err(RpcError::new(
            codes::ALREADY_EXISTS,
            format!("worktree folder {wt_rel} already exists"),
        ));
    }
    let wt_abs = root.abs(&wt_rel);
    let wt_str = wt_abs.to_string_lossy().into_owned();
    let mut args = vec!["worktree", "add", "-b", branch, "--", &wt_str];
    if let Some(b) = base {
        args.push(b);
    }
    ok(&dir, false, "worktree add", &args, None).await?;
    Ok(wt_abs)
}

async fn remote_terminal(
    ctx: &Arc<Ctx>,
    name: String,
    cwd: PathBuf,
    argv: Vec<String>,
    meta: Value,
) -> RpcResult<Value> {
    ctx.require("terminal")?;
    let ctx2 = ctx.clone();
    let argv: Vec<OsString> = std::iter::once("git".into())
        .chain(argv.into_iter().map(OsString::from))
        .collect();
    let t = tokio::task::spawn_blocking(move || {
        term::spawn(
            &ctx2,
            SpawnSpec {
                kind: "git".into(),
                name,
                argv,
                cwd,
                env: vec![],
                meta,
                cols: 100,
                rows: 24,
            },
        )
    })
    .await
    .map_err(|e| RpcError::internal(e.to_string()))??;
    Ok(json!({"terminal": t.info()}))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Params {
    root: String,
    #[serde(default)]
    path: String,
    #[serde(default)]
    paths: Vec<String>,
    #[serde(default)]
    file: Option<String>,
    #[serde(default)]
    staged: bool,
    #[serde(default)]
    rev: Option<String>,
    #[serde(default)]
    message: Option<String>,
    #[serde(default)]
    branch: Option<String>,
    #[serde(default)]
    base: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
    #[serde(default)]
    force: bool,
    #[serde(default)]
    confirm: bool,
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    ctx.require("git")?;
    let p: Params = params(p)?;
    let repo = Repo {
        root: p.root.clone(),
        path: p.path.clone(),
    };
    let dir = repo_dir(ctx, &repo)?;
    let need = |v: &Option<String>, what: &str| -> RpcResult<String> {
        v.clone()
            .ok_or_else(|| RpcError::bad_request(format!("missing {what}")))
    };
    let v = match m {
        "git.status" => status(&dir).await?,
        "git.branches" => branches(&dir).await?,
        "git.log" => log(&dir, p.limit.unwrap_or(50)).await?,
        "git.diff" => {
            let top = toplevel(&dir).await?;
            let mut args = vec![
                "diff",
                "--no-ext-diff",
                "--no-textconv",
                "--no-color",
                "-U3",
            ];
            if p.staged {
                args.push("--cached");
            }
            let file;
            if let Some(f) = &p.file {
                file = f.clone();
                check_paths(std::slice::from_ref(&file))?;
                args.push("--");
                args.push(&file);
            }
            let c = ok(&top, true, "diff", &args, None).await?;
            json!({"diff": c.stdout_str(), "truncated": c.truncated})
        }
        "git.show" => {
            let rev = p.rev.clone().unwrap_or_else(|| "HEAD".into());
            let file = need(&p.file, "file")?;
            check_paths(std::slice::from_ref(&file))?;
            if rev != ":0" {
                check_rev(&rev)?;
            }
            let spec = if rev == ":0" {
                format!(":0:{file}")
            } else {
                format!("{rev}:{file}")
            };
            let c = git(
                &dir,
                true,
                &["show", "--no-textconv", "--end-of-options", &spec],
                None,
            )
            .await?;
            if c.ok() {
                json!({"exists": true, "content": c.stdout_str(), "binary": crate::fs::is_binary(&c.stdout), "truncated": c.truncated})
            } else {
                json!({"exists": false})
            }
        }
        "git.init" => {
            ctx.root(&p.root)?.check_writable()?;
            ok(&dir, false, "init", &["init"], None).await?;
            status(&dir).await?
        }
        "git.stage" => {
            check_paths(&p.paths)?;
            let top = toplevel(&dir).await?;
            let mut args = vec!["add", "--"];
            args.extend(p.paths.iter().map(String::as_str));
            ok(&top, false, "add", &args, None).await?;
            json!({})
        }
        "git.unstage" => {
            check_paths(&p.paths)?;
            let has_head = git(&dir, true, &["rev-parse", "--verify", "-q", "HEAD"], None)
                .await?
                .ok();
            let mut args = if has_head {
                vec!["restore", "--staged", "--"]
            } else {
                vec!["rm", "--cached", "-r", "-q", "--"]
            };
            args.extend(p.paths.iter().map(String::as_str));
            ok(&toplevel(&dir).await?, false, "unstage", &args, None).await?;
            json!({})
        }
        "git.discard" => {
            check_paths(&p.paths)?;
            if !p.confirm {
                return Err(RpcError::confirm("discarding uncommitted changes"));
            }
            let mut args = vec!["restore", "--worktree", "--"];
            args.extend(p.paths.iter().map(String::as_str));
            ok(&toplevel(&dir).await?, false, "restore", &args, None).await?;
            json!({})
        }
        "git.commit" => {
            let msg = need(&p.message, "message")?;
            if msg.trim().is_empty() || msg.len() > 65536 {
                return Err(RpcError::bad_request(
                    "commit message must be 1-65536 characters",
                ));
            }
            ok(
                &dir,
                false,
                "commit",
                &["commit", "--cleanup=strip", "-F", "-"],
                Some(msg.into_bytes()),
            )
            .await?;
            log(&dir, 1).await?
        }
        "git.switch" => {
            let b = need(&p.branch, "branch")?;
            check_branch(&dir, &b).await?;
            ok(
                &dir,
                false,
                "switch",
                &["switch", "--end-of-options", &b],
                None,
            )
            .await?;
            status(&dir).await?
        }
        "git.create_branch" => {
            let b = need(&p.branch, "branch")?;
            check_branch(&dir, &b).await?;
            let mut args = vec!["switch", "-c", &b];
            let base;
            if let Some(x) = &p.base {
                check_rev(x)?;
                base = x.clone();
                args.push(&base);
            }
            ok(&dir, false, "switch -c", &args, None).await?;
            status(&dir).await?
        }
        "git.set_identity" => {
            let name = need(&p.name, "name")?;
            let email = need(&p.email, "email")?;
            for (k, v) in [("name", &name), ("email", &email)] {
                if v.trim().is_empty() || v.len() > 200 || v.chars().any(|c| c.is_control()) {
                    return Err(RpcError::bad_request(format!("invalid {k}")));
                }
            }
            ok(&dir, false, "config", &["config", "user.name", &name], None).await?;
            ok(
                &dir,
                false,
                "config",
                &["config", "user.email", &email],
                None,
            )
            .await?;
            json!({})
        }
        "git.worktree_list" => {
            let c = ok(
                &dir,
                true,
                "worktree list",
                &["worktree", "list", "--porcelain"],
                None,
            )
            .await?;
            json!({"worktrees": parse_worktrees(&c.stdout_str())})
        }
        "git.worktree_add" => {
            let b = need(&p.branch, "branch")?;
            let path = add_worktree(
                ctx,
                &PathRef {
                    root: p.root.clone(),
                    path: p.path.clone(),
                },
                &b,
                p.base.as_deref(),
            )
            .await?;
            let rel = ctx.root(&p.root)?.rel_of(&path);
            json!({"path": path, "rel": rel, "branch": b})
        }
        "git.worktree_remove" => {
            let target = need(&p.file, "worktree path (file)")?;
            let root = ctx.root(&p.root)?;
            root.check_writable()?;
            let wt = dir_path(
                ctx,
                &PathRef {
                    root: p.root.clone(),
                    path: target,
                },
            )?;
            if !p.confirm {
                return Err(RpcError::confirm("removing a worktree"));
            }
            let wt_s = wt.to_string_lossy().into_owned();
            let mut args = vec!["worktree", "remove"];
            if p.force {
                args.push("--force");
            }
            args.push("--");
            args.push(&wt_s);
            ok(&dir, false, "worktree remove", &args, None).await?;
            json!({})
        }
        "git.pull" | "git.push" | "git.fetch" => {
            if !p.confirm {
                return Err(RpcError::confirm(&format!("{} with a remote", &m[4..])));
            }
            let mut argv = vec![m[4..].to_string()];
            if m == "git.push" {
                let up = git(
                    &dir,
                    true,
                    &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
                    None,
                )
                .await?;
                if !up.ok() {
                    let remotes = ok(&dir, true, "remote", &["remote"], None)
                        .await?
                        .stdout_str();
                    let remote = remotes
                        .lines()
                        .find(|r| *r == "origin")
                        .or_else(|| remotes.lines().next());
                    let Some(remote) = remote else {
                        return Err(RpcError::bad_request("this repository has no remote")
                            .hint("Add one in a terminal: git remote add origin <url>"));
                    };
                    let head = ok(
                        &dir,
                        true,
                        "rev-parse",
                        &["rev-parse", "--abbrev-ref", "HEAD"],
                        None,
                    )
                    .await?
                    .stdout_str();
                    let head = head.trim().to_string();
                    check_arg("branch", &head, 200)?;
                    check_arg("remote", remote, 200)?;
                    argv.extend(["-u".to_string(), remote.to_string(), head]);
                }
            }
            remote_terminal(
                ctx,
                format!("git {}", &m[4..]),
                dir,
                argv,
                json!({"git": &m[4..]}),
            )
            .await?
        }
        "git.clone" => {
            let url = need(&p.url, "url")?;
            check_url(&url)?;
            let root = ctx.root(&p.root)?;
            root.check_writable()?;
            let default_name = url
                .trim_end_matches('/')
                .trim_end_matches(".git")
                .rsplit(['/', ':'])
                .next()
                .unwrap_or("repo")
                .to_string();
            let name = p.name.clone().unwrap_or(default_name);
            crate::fs::confine::check_name(&name)?;
            if name.starts_with('-') {
                return Err(RpcError::bad_request("folder name cannot start with '-'"));
            }
            let target = if p.path.is_empty() {
                name.clone()
            } else {
                format!("{}/{name}", p.path)
            };
            if resolve(root, &target, false, rustix::fs::OFlags::PATH)?.exists() {
                return Err(RpcError::new(
                    codes::ALREADY_EXISTS,
                    format!("{target} already exists"),
                ));
            }
            if !p.confirm {
                return Err(RpcError::confirm("cloning a remote repository"));
            }
            let argv = vec![
                "-c".into(),
                "protocol.ext.allow=never".into(),
                "-c".into(),
                "protocol.file.allow=never".into(),
                "clone".into(),
                "--".into(),
                url.clone(),
                name.clone(),
            ];
            remote_terminal(
                ctx,
                format!("git clone {name}"),
                dir,
                argv,
                json!({"git": "clone", "target": target}),
            )
            .await?
        }
        _ => return Err(unknown(m)),
    };
    Ok(v.into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_validation() {
        for ok in [
            "https://github.com/a/b.git",
            "git@github.com:a/b.git",
            "ssh://git@host/x",
            "git://host/x",
        ] {
            assert!(check_url(ok).is_ok(), "{ok}");
        }
        for bad in [
            "ext::sh -c touch% /tmp/pwned",
            "--upload-pack=touch /tmp/x",
            "file:///etc",
            "/home/user/repo",
            "fd::17",
            "https://a b",
            "-u",
            "",
        ] {
            assert!(check_url(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn rev_and_arg_validation() {
        assert!(check_rev("HEAD~2").is_ok());
        assert!(check_rev("origin/main").is_ok());
        for bad in ["--output=/tmp/x", "-p", "HEAD;rm", "a b", "$(x)"] {
            assert!(check_rev(bad).is_err(), "{bad}");
        }
        assert!(check_paths(&["/etc/passwd".into()]).is_err());
        assert!(check_paths(&["a\0b".into()]).is_err());
        assert!(
            check_paths(&["src/main.rs".into(), "-rf".into()]).is_ok(),
            "paths are passed after --"
        );
    }

    #[test]
    fn parses_worktree_list() {
        let out = "worktree /w/repo\nHEAD abc\nbranch refs/heads/main\n\nworktree /w/.ks-worktrees/repo-a\nHEAD def\nbranch refs/heads/agent/a\nlocked\n\n";
        let v = parse_worktrees(out);
        assert_eq!(v.len(), 2);
        assert_eq!(v[0]["path"], "/w/repo");
        assert_eq!(v[1]["branch"], "agent/a");
        assert_eq!(v[1]["locked"], true);
    }

    #[test]
    fn parses_porcelain_v2() {
        let out = b"# branch.oid abc\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +2 -1\0\
1 .M N... 100644 100644 100644 aaa bbb src/a b.rs\0\
2 R. N... 100644 100644 100644 aaa bbb R100 new.rs\0old.rs\0\
? untracked.txt\0";
        let v = parse_status(out);
        assert_eq!(v["branch"]["head"], "main");
        assert_eq!(v["branch"]["ahead"], 2);
        assert_eq!(v["branch"]["behind"], 1);
        let f = v["files"].as_array().unwrap();
        assert_eq!(f[0]["path"], "src/a b.rs");
        assert_eq!(f[0]["worktree"], "M");
        assert_eq!(f[1]["path"], "new.rs");
        assert_eq!(f[1]["orig_path"], "old.rs");
        assert_eq!(f[2]["untracked"], true);
    }
}
