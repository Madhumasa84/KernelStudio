//! Protocol fuzzing against the real runtime binary: well-framed requests
//! with hostile parameters (wrong types, traversal, argument and shell
//! injection probes, huge values) for every method that does not reach the
//! network or launch agents. The runtime must answer each request exactly
//! once with a known error code or a result, never report `internal`, stay
//! up, and leave everything outside its writable root untouched.
//!
//! Deterministic: the seed is fixed. `KS_FUZZ_SEED` and `KS_FUZZ_ITERS`
//! override it for longer local runs.

mod common;

use std::collections::BTreeMap;
use std::path::Path;

use common::*;
use serde_json::{Map, Value, json};

/// Methods exercised. Excluded on purpose: `session.shutdown` (ends the
/// session), network and install operations (`git.clone/fetch/pull/push`,
/// `agents.*`, `jobs.start`, `adapter.query`), and `term.create`, whose
/// `run`/`snippet` kinds execute code by design.
const METHODS: &[&str] = &[
    "session.info",
    "session.ping",
    "fs.roots",
    "fs.list",
    "fs.stat",
    "fs.read",
    "fs.read_chunk",
    "fs.write",
    "fs.create",
    "fs.move",
    "fs.copy",
    "fs.delete",
    "fs.search",
    "fs.watch",
    "fs.unwatch",
    "fs.upload_begin",
    "fs.upload_chunk",
    "fs.upload_finish",
    "fs.upload_cancel",
    "term.list",
    "term.attach",
    "term.resize",
    "term.rename",
    "term.close",
    "proc.list",
    "proc.signal",
    "res.snapshot",
    "res.subscribe",
    "res.unsubscribe",
    "git.status",
    "git.init",
    "git.branches",
    "git.switch",
    "git.create_branch",
    "git.diff",
    "git.show",
    "git.log",
    "git.stage",
    "git.unstage",
    "git.discard",
    "git.commit",
    "git.set_identity",
    "git.worktree_list",
    "git.worktree_add",
    "git.worktree_remove",
    "data.sources",
    "data.stat",
    "data.preview",
    "exp.list",
    "exp.runs",
    "exp.metrics",
    "exp.artifacts",
    "exp.export",
    "exp.delete_run",
    "workspace.plan",
    "workspace.export",
    "workspace.restore_plan",
    "workspace.restore",
    "settings.get",
    "settings.set",
    "templates.list",
    "templates.create",
    "jobs.list",
    "jobs.log",
    "jobs.cancel",
    "lsp.start",
    "lsp.stop",
    "lsp.complete",
    "lsp.describe",
    "lsp.hover",
    "lsp.definition",
];

const KEYS: &[&str] = &[
    "root",
    "path",
    "to_root",
    "to_path",
    "id",
    "offset",
    "limit",
    "length",
    "content",
    "expected_revision",
    "force",
    "confirm",
    "overwrite",
    "dir",
    "name",
    "file",
    "query",
    "paths",
    "message",
    "branch",
    "rev",
    "action",
    "upload_id",
    "size",
    "run_id",
    "runs",
    "experiment",
    "interval_ms",
    "source",
    "dest",
    "include",
    "exclude",
    "template",
    "values",
    "max_bytes",
    "data",
    "bytes",
    "kind",
    "cols",
    "rows",
    "email",
    "glob",
    "regex",
    "case",
    "staged",
    "format",
    "files",
    "allow_flagged",
    "base",
    "new_branch",
    "settings",
    "position",
    "trigger",
    "list",
    "index",
    "version",
    "text",
    "changes",
];

const PROBES: &[&str] = &[
    "",
    "work",
    "input",
    "nope",
    ".",
    "..",
    "../..",
    "../outside/sentinel.txt",
    "/etc/passwd",
    "a/../../b",
    "dataset/../../outside",
    "dataset/train.csv",
    "-rf",
    "--upload-pack=touch PWNED",
    "--output=PWNED",
    "-c core.pager=touch PWNED",
    "$(touch PWNED)",
    "`touch PWNED`",
    "; touch PWNED",
    "|touch PWNED",
    "x\u{0}y",
    "\u{202e}gpj.exe",
    "📁/ünï",
    "HEAD",
    "HEAD~999",
    "refs/heads/../../x",
    "main",
    ":(top)*",
    "*",
    "**/*",
    "kill",
    "interrupt",
    "terminate",
    "csv",
    "json",
];

struct Rng(u64);

impl Rng {
    fn next(&mut self) -> u64 {
        // xorshift64*
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
    fn pick<'a>(&mut self, xs: &'a [&'a str]) -> &'a str {
        xs[self.below(xs.len())]
    }
}

fn value(r: &mut Rng, depth: u32) -> Value {
    match r.below(if depth > 1 { 9 } else { 12 }) {
        0 => Value::Null,
        1 => json!(r.below(2) == 1),
        2 => [
            json!(0),
            json!(1),
            json!(-1),
            json!(7),
            json!(65_535),
            json!(4_294_967_296_u64),
            json!(u64::MAX),
        ][r.below(7)]
        .clone(),
        3 => json!(-1e308),
        4 => json!("x".repeat(r.below(20_000))),
        5..=8 => json!(r.pick(PROBES)),
        9 => Value::Array((0..r.below(4)).map(|_| value(r, depth + 1)).collect()),
        10 => {
            let mut m = Map::new();
            m.insert("root".into(), json!(r.pick(&["work", "input", "x"])));
            m.insert("path".into(), json!(r.pick(PROBES)));
            Value::Object(m)
        }
        _ => params(r, depth + 1),
    }
}

fn params(r: &mut Rng, depth: u32) -> Value {
    let mut m = Map::new();
    // Usually a plausible root, so requests get past the first check.
    if r.below(4) != 0 {
        m.insert(
            "root".into(),
            json!(r.pick(&["work", "work", "input", "data", ""])),
        );
    }
    for _ in 0..r.below(5) {
        m.insert(r.pick(KEYS).into(), value(r, depth));
    }
    Value::Object(m)
}

/// Real parameter names per method (from the `#[derive(Deserialize)]`
/// structs), so most requests get past schema checks into path resolution,
/// git argument handling and archive validation.
const FIELDS: &[(&str, &[&str])] = &[
    ("fs.list", &["root", "path", "offset", "limit"]),
    ("fs.stat", &["root", "path"]),
    ("fs.read", &["root", "path", "max_bytes"]),
    ("fs.read_chunk", &["root", "path", "offset", "length"]),
    (
        "fs.write",
        &["root", "path", "content", "expected_revision", "force"],
    ),
    ("fs.create", &["root", "path", "dir"]),
    (
        "fs.move",
        &["root", "path", "to_root", "to_path", "overwrite", "confirm"],
    ),
    ("fs.copy", &["root", "path", "to_root", "to_path"]),
    ("fs.delete", &["root", "path", "confirm"]),
    (
        "fs.search",
        &[
            "root",
            "path",
            "query",
            "content",
            "regex",
            "case_sensitive",
            "include_hidden",
            "max_results",
        ],
    ),
    ("fs.watch", &["root", "path"]),
    ("fs.upload_begin", &["root", "path", "size", "overwrite"]),
    ("fs.upload_chunk", &["upload_id", "offset"]),
    ("fs.upload_finish", &["upload_id"]),
    ("data.preview", &["root", "path", "limit"]),
    ("data.stat", &["root", "path"]),
    ("lsp.start", &["root"]),
    ("lsp.complete", &["root", "path", "position", "trigger"]),
    ("lsp.describe", &["root", "list", "index"]),
    ("lsp.hover", &["root", "path", "position"]),
    ("lsp.definition", &["root", "path", "position"]),
    ("proc.signal", &["id", "action", "confirm"]),
    ("term.resize", &["id", "cols", "rows"]),
    ("term.close", &["id", "confirm"]),
    ("term.attach", &["id"]),
    ("term.rename", &["id", "name"]),
    ("templates.create", &["template", "dest", "name"]),
    ("workspace.plan", &["root", "path", "dest"]),
    (
        "workspace.export",
        &[
            "root",
            "path",
            "dest",
            "files",
            "allow_flagged",
            "experiments",
            "settings",
            "overwrite",
            "confirm",
        ],
    ),
    ("workspace.restore_plan", &["archive", "dest"]),
    (
        "workspace.restore",
        &[
            "archive",
            "dest",
            "overwrite",
            "experiments",
            "settings",
            "confirm",
        ],
    ),
    (
        "exp.export",
        &["run_ids", "experiment", "format", "dest", "overwrite"],
    ),
    ("exp.metrics", &["run_ids", "keys", "max_points"]),
    (
        "git.",
        &[
            "root", "path", "paths", "file", "staged", "rev", "message", "branch", "base", "name",
            "email", "url", "limit", "force", "confirm",
        ],
    ),
];

fn field_value(r: &mut Rng, field: &str) -> Value {
    match field {
        "root" | "to_root" => json!(r.pick(&["work", "work", "work", "input", "data", "nope"])),
        "path" | "to_path" | "file" | "archive" | "name" | "rev" | "branch" | "base" | "query"
        | "url" | "template" | "experiment" | "action" | "format" | "content" | "message"
        | "expected_revision" | "email" => {
            if r.below(10) == 0 {
                value(r, 1)
            } else {
                json!(r.pick(PROBES))
            }
        }
        "dest" => match r.below(3) {
            0 => json!({"root": r.pick(&["work", "input"]), "path": r.pick(PROBES)}),
            _ => json!(r.pick(PROBES)),
        },
        "paths" | "files" | "allow_flagged" | "run_ids" | "keys" => {
            Value::Array((0..r.below(4)).map(|_| json!(r.pick(PROBES))).collect())
        }
        "offset" | "limit" | "length" | "max_bytes" | "size" | "upload_id" | "id" | "cols"
        | "rows" | "max_results" | "max_points" => [
            json!(0),
            json!(1),
            json!(3),
            json!(65_535),
            json!(u32::MAX),
            json!(u64::MAX),
            json!(-1),
        ][r.below(7)]
        .clone(),
        _ => json!(r.below(2) == 1),
    }
}

fn structured(r: &mut Rng, m: &str) -> Option<Value> {
    let (_, fields) = FIELDS
        .iter()
        .find(|(k, _)| m == *k || (k.ends_with('.') && m.starts_with(k)))?;
    let mut o = Map::new();
    for f in fields.iter() {
        if *f == "root" || *f == "path" || r.below(2) == 0 {
            o.insert((*f).into(), field_value(r, f));
        }
    }
    Some(Value::Object(o))
}

fn snapshot(dir: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
    for e in std::fs::read_dir(dir).unwrap() {
        let e = e.unwrap();
        let p = e.path();
        let ft = e.file_type().unwrap();
        let key = p.to_string_lossy().into_owned();
        if ft.is_dir() {
            out.insert(key + "/", Vec::new());
            snapshot(&p, out);
        } else if ft.is_symlink() {
            out.insert(
                key,
                std::fs::read_link(&p)
                    .unwrap()
                    .into_os_string()
                    .into_encoded_bytes(),
            );
        } else {
            out.insert(key, std::fs::read(&p).unwrap());
        }
    }
}

fn find(dir: &Path, name: &str) -> Vec<String> {
    let mut hits = Vec::new();
    for e in std::fs::read_dir(dir).into_iter().flatten().flatten() {
        let p = e.path();
        // Files *named* after a probe (fs.create may make "$(touch PWNED)")
        // are fine; a probe that ran creates a file named exactly `name`.
        if e.file_name().to_string_lossy() == name {
            hits.push(p.display().to_string());
        }
        if e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
            hits.extend(find(&p, name));
        }
    }
    hits
}

const KNOWN: &[&str] = &[
    "bad_request",
    "unknown_method",
    "not_found",
    "already_exists",
    "permission_denied",
    "read_only",
    "outside_workspace",
    "conflict",
    "too_large",
    "unsupported",
    "feature_disabled",
    "confirmation_required",
    "busy",
    "timeout",
    "cancelled",
    "io",
    "command_failed",
    "protocol",
];

#[test]
fn hostile_parameters_never_crash_escape_or_report_internal_errors() {
    let seed = std::env::var("KS_FUZZ_SEED")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0x5eed_1234_u64);
    let iters: usize = std::env::var("KS_FUZZ_ITERS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(3000);
    let t = workspace();
    // Content the runtime must never change or read through a root.
    std::fs::create_dir_all(t.path().join("outside")).unwrap();
    std::fs::write(t.path().join("outside/sentinel.txt"), "do not touch").unwrap();
    std::fs::write(t.path().join("work/a.txt"), "hello\n").unwrap();
    std::os::unix::fs::symlink("../outside", t.path().join("work/escape")).unwrap();
    let mut before_outside = BTreeMap::new();
    snapshot(&t.path().join("outside"), &mut before_outside);
    let mut before_input = BTreeMap::new();
    snapshot(&t.path().join("input"), &mut before_input);

    let mut c = Client::start(t.path());
    let mut r = Rng(seed.wrapping_mul(2).wrapping_add(1));
    let mut codes: BTreeMap<String, usize> = BTreeMap::new();
    for i in 0..iters {
        let m = r.pick(METHODS);
        let p = match r.below(10) {
            0 => value(&mut r, 1), // not an object at all
            1..=3 => params(&mut r, 0),
            _ => structured(&mut r, m).unwrap_or_else(|| params(&mut r, 0)),
        };
        let att = if r.below(4) == 0 {
            vec![b'z'; r.below(70_000)]
        } else {
            Vec::new()
        };
        let shown = p.to_string();
        let (res, _) = c.request_with(m, p, att);
        let code = match res {
            Ok(_) => "ok".to_string(),
            Err(e) => {
                if std::env::var_os("KS_FUZZ_VERBOSE").is_some() {
                    eprintln!("{m}: {} {}", e["code"], e["message"]);
                }
                e["code"].as_str().unwrap_or("<missing>").to_string()
            }
        };
        assert!(
            code == "ok" || KNOWN.contains(&code.as_str()),
            "iteration {i}: {m} {} -> unexpected error code {code}",
            &shown[..shown.len().min(300)]
        );
        *codes.entry(code).or_default() += 1;
        if r.below(8) == 0 {
            // Junk notes: they have no response, only `note.error` events.
            let n = r.pick(&[
                "term.input",
                "term.ack",
                "lsp.open",
                "lsp.change",
                "lsp.close",
                "fs.list",
                "nope",
            ]);
            c.note(n, params(&mut r, 0), vec![0xff; r.below(100)]);
        }
    }
    c.ok("session.ping", json!({}));
    eprintln!("fuzz seed {seed:#x}, {iters} requests: {codes:?}");

    let mut after_outside = BTreeMap::new();
    snapshot(&t.path().join("outside"), &mut after_outside);
    assert_eq!(
        before_outside, after_outside,
        "content outside the roots changed"
    );
    let mut after_input = BTreeMap::new();
    snapshot(&t.path().join("input"), &mut after_input);
    assert_eq!(before_input, after_input, "the read-only root changed");
    let mut pwned = find(t.path(), "PWNED");
    pwned.extend(find(Path::new(env!("CARGO_MANIFEST_DIR")), "PWNED"));
    assert!(pwned.is_empty(), "an injection probe ran: {pwned:?}");
}
