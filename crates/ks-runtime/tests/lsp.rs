//! Python language servers: the `lsp` namespace.
//!
//! The exact behaviour is tested with a stand-in server, so the tests do not
//! depend on what is installed; the last test talks to the real ones that are.

mod common;

use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};
use std::time::Duration;

use common::*;
use ks_protocol::{Message, Packet};
use serde_json::{Value, json};

const TIMEOUT: Duration = Duration::from_secs(20);
const SERVERS: [&str; 3] = ["basedpyright-langserver", "pylsp", "jedi-language-server"];

/// Answers like a language server and writes down every message it gets.
/// Words in the text of the last file it was given make it misbehave.
const STAND_IN: &str = r#"
import json, os, sys, time
seen = open(os.environ["SEEN"], "a")
def note(o): seen.write(json.dumps(o) + "\n"); seen.flush()
def send(o):
    b = json.dumps({"jsonrpc": "2.0", **o}).encode()
    sys.stdout.buffer.write(b"Content-Length: %d\r\n\r\n" % len(b) + b); sys.stdout.buffer.flush()
def at(l, a, b): return {"start": {"line": l, "character": a}, "end": {"line": l, "character": b}}
note({"started": sys.argv[1:], "cwd": os.getcwd(), "pid": os.getpid()})
text, root = "", ""
while True:
    n = 0
    while True:
        h = sys.stdin.buffer.readline()
        if not h: note({"ended": True}); sys.exit(0)
        if not h.strip(): break
        n = int(h.split(b":")[1])
    m = json.loads(sys.stdin.buffer.read(n)); note(m)
    name, p = m.get("method"), m.get("params")
    def reply(r): send({"id": m["id"], "result": r})
    if name == "initialize":
        root = p["rootUri"]
        reply({"capabilities": {"textDocumentSync": {"openClose": True, "change": 2},
            "completionProvider": {"triggerCharacters": ["."], "resolveProvider": True}, "hoverProvider": True, "definitionProvider": {}}})
    elif name == "initialized":
        send({"id": "c", "method": "workspace/configuration", "params": {"items": [{"section": "python"}, {"section": "basedpyright.analysis"}, {"section": "nope"}]}})
        send({"id": "e", "method": "workspace/applyEdit", "params": {"edit": {}}})
    elif name == "textDocument/didOpen" or name == "textDocument/didChange":
        d = p["textDocument"]; text = d["text"] if name.endswith("Open") else p["contentChanges"][-1]["text"]
        if "CRASH" in text: sys.stderr.write("Traceback (most recent call last):\nMemoryError: no room\n"); sys.exit(3)
        if "NOISE" in text: print("hello from a plugin", flush=True)
        if "HANG" in text: time.sleep(60)
        send({"method": "textDocument/publishDiagnostics", "params": {"uri": "file:///etc/passwd", "diagnostics": []}})
        # The same file, quoted in another way than the runtime quotes it.
        send({"method": "textDocument/publishDiagnostics", "params": {"uri": d["uri"].replace("_", "%5f"), "version": d["version"], "diagnostics": [
            {"range": at(0, 0, 3), "severity": 1, "code": "reportX", "source": "stand-in", "message": "wrong " + "x" * 2000, "data": {"big": 1}},
            {"range": at(1, 0, 1), "code": 7, "message": "no severity"},
            {"range": at(2, 0, 1), "severity": 4, "message": "a hint", "tags": [1]}] + [{"range": at(3, 0, 1), "severity": 2, "message": "m" * 900}] * (3000 if "MANY" in text else 0)}})
    elif name == "textDocument/completion":
        if "SLOW" in text: continue
        n = 9 * 1024 * 1024 if "BIG" in text else 10
        count = 900 if "MANY" in text else 2
        reply({"isIncomplete": False, "items": [{"label": "item%04d" % (count - i), "kind": 3, "sortText": "%04d" % (count - i), "detail": "d", "data": {"i": count - i, "pad": "p" * n},
            "textEdit": {"range": at(p["position"]["line"], 0, 2), "newText": "new%d" % (count - i)}, "command": {"command": "rm"}} for i in range(count)]})
    elif name == "completionItem/resolve": reply({**p, "documentation": {"kind": "markdown", "value": "about **%d**" % p["data"]["i"]}})
    elif name == "textDocument/hover": reply({"contents": [{"language": "python", "value": "def f()"}, "words"], "range": at(0, 0, 3)} if p["position"]["line"] == 0 else None)
    elif name == "textDocument/definition":
        reply([{"uri": "file:///usr/lib/python3/json/__init__.py", "range": at(4, 1, 2)},
            {"uri": root + "/pkg/b%20c.py", "range": at(1, 4, 5)}, {"uri": root + "/link.py", "range": at(0, 0, 1)}, {"uri": root + "/gone.py", "range": at(0, 0, 1)}])
"#;

/// A session whose environment has the stand-in installed as `names`. As
/// basedpyright it is used on every machine; under another name, a real
/// server that is installed can come first.
fn session(names: &[&str], env: &[(&str, &Path)]) -> (tempfile::TempDir, Client, PathBuf) {
    let t = workspace();
    let cfg = venv(t.path());
    let seen = t.path().join("seen");
    std::fs::write(&seen, "").unwrap();
    for n in names {
        let p = t.path().join("venv/bin").join(n);
        std::fs::write(&p, format!("#!/usr/bin/env python3\n{STAND_IN}")).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    let mut all = vec![("SEEN", seen.as_path())];
    all.extend_from_slice(env);
    let c = Client::start_env(cfg, &all);
    (t, c, seen)
}

fn seen(log: &Path) -> Vec<Value> {
    let text = std::fs::read_to_string(log).unwrap();
    let whole = &text[..text.rfind('\n').map_or(0, |i| i + 1)];
    whole
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}

/// Wait until the stand-in has been told something.
fn told(log: &Path, f: impl Fn(&Value) -> bool) -> Value {
    for _ in 0..400 {
        if let Some(v) = seen(log).into_iter().find(|v| f(v)) {
            return v;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("the server was never told: {:#?}", seen(log));
}

fn event(c: &mut Client, name: &str, limit: Duration) -> Option<Value> {
    let is = |p: &Packet| matches!(&p.msg, Message::Evt { e, .. } if e == name);
    match c.wait_for(is, limit)?.msg {
        Message::Evt { p, .. } => Some(p),
        _ => None,
    }
}

fn open(c: &mut Client, path: &str, text: &str) {
    let p = json!({"root": "work", "path": path, "version": 1, "text": text});
    c.note("lsp.open", p, vec![]);
}

fn at(path: &str, line: u32, character: u32) -> Value {
    json!({"root": "work", "path": path, "position": {"line": line, "character": character}})
}

fn work() -> Value {
    json!({"root": "work"})
}

fn servers(c: &mut Client) -> Vec<Value> {
    let r = c.ok("proc.list", json!({}));
    let all = r["processes"].as_array().unwrap().iter();
    all.filter(|p| p["kind"] == "language server" && p["state"] == "running")
        .cloned()
        .collect()
}

#[test]
fn carries_messages_between_editor_and_server() {
    let (t, mut c, log) = session(&["pylsp", "basedpyright-langserver"], &[]);
    let dir = t.path().join("work").canonicalize().unwrap();
    std::fs::create_dir(dir.join("pkg")).unwrap();
    std::fs::write(dir.join("pkg/b c.py"), "").unwrap();
    symlink("/etc/passwd", dir.join("link.py")).unwrap();

    // The first in the order of preference is started, once, outside the
    // project, and is listed with the other processes.
    let r = c.ok("lsp.start", work());
    assert_eq!(r["server"], "basedpyright");
    assert_eq!(
        r["capabilities"],
        json!({"textDocumentSync": 2, "completionProvider": {"triggerCharacters": ["."]},
               "hoverProvider": true, "definitionProvider": true})
    );
    assert_eq!(c.ok("lsp.start", work())["server"], "basedpyright");
    let list = servers(&mut c);
    assert_eq!(list.len(), 1, "{list:?}");
    assert_eq!(list[0]["label"], "basedpyright");
    let started = told(&log, |m| !m["started"].is_null());
    assert_eq!(
        (&started["started"], &started["cwd"]),
        (&json!(["--stdio"]), &json!("/"))
    );
    let init = told(&log, |m| m["method"] == "initialize");
    let root = format!("file://{}", dir.display());
    assert_eq!(init["params"]["rootUri"], root.as_str());

    // It gets its settings, with the notebook's interpreter, and cannot have
    // the editor change anything.
    let conf = told(&log, |m| m["id"] == "c");
    assert_eq!(
        conf["result"][0]["pythonPath"],
        json!(t.path().join("venv/bin/python"))
    );
    assert_eq!(conf["result"][1]["diagnosticMode"], "openFilesOnly");
    assert_eq!(conf["result"][2], Value::Null);
    assert_eq!(told(&log, |m| m["id"] == "e")["error"]["code"], -32601);

    // An opened file comes back with its problems: hints left out, long
    // messages cut, and only for files that are open.
    open(&mut c, "pkg/a_é.py", "x = 1\n");
    let opened = told(&log, |m| m["method"] == "textDocument/didOpen");
    assert_eq!(
        opened["params"]["textDocument"],
        json!({"uri": format!("{root}/pkg/a_%C3%A9.py"), "languageId": "python", "version": 1, "text": "x = 1\n"})
    );
    let p = event(&mut c, "lsp.problems", TIMEOUT).unwrap();
    assert_eq!(
        (&p["root"], &p["path"], &p["version"], &p["server"]),
        (
            &json!("work"),
            &json!("pkg/a_é.py"),
            &json!(1),
            &json!("basedpyright")
        )
    );
    let found = p["problems"].as_array().unwrap();
    assert_eq!(found.len(), 2, "{found:?}");
    assert_eq!(found[0]["code"], "reportX");
    assert_eq!(found[0]["source"], "stand-in");
    assert_eq!(found[0]["message"].as_str().unwrap().len(), 1000);
    assert_eq!(found[0]["data"], Value::Null, "only what is shown is sent");
    assert_eq!(
        found[1],
        json!({"range": {"start": {"line": 1, "character": 0}, "end": {"line": 1, "character": 1}},
               "severity": 1, "code": "7", "source": null, "message": "no severity"})
    );

    // A change is delivered before the question that follows it.
    let range = json!({"start": {"line": 0, "character": 4}, "end": {"line": 0, "character": 5}});
    c.note(
        "lsp.change",
        json!({"root": "work", "path": "pkg/a_é.py", "version": 2, "changes": [{"range": range, "text": "it"}]}),
        vec![],
    );
    let mut ask = at("pkg/a_é.py", 0, 6);
    ask["trigger"] = json!(".");
    let r = c.ok("lsp.complete", ask);
    let methods: Vec<Value> = seen(&log).iter().map(|m| m["method"].clone()).collect();
    let place = |n: &str| methods.iter().position(|m| m == n).unwrap();
    assert!(place("textDocument/didChange") < place("textDocument/completion"));
    let change = told(&log, |m| m["method"] == "textDocument/didChange");
    assert_eq!(
        change["params"]["contentChanges"],
        json!([{"range": range, "text": "it"}])
    );
    let q = told(&log, |m| m["method"] == "textDocument/completion");
    assert_eq!(
        q["params"]["context"],
        json!({"triggerKind": 2, "triggerCharacter": "."})
    );
    assert_eq!(
        r["itemDefaults"]["editRange"],
        json!({"start": {"line": 0, "character": 0}, "end": {"line": 0, "character": 2}})
    );
    assert_eq!(
        r["items"][0],
        json!({"label": "item0002", "kind": 3, "sortText": "0002", "detail": "d", "textEditText": "new2"})
    );

    // Documentation is asked for by place in the last list.
    let item = |list: &Value, index: u32| json!({"root": "work", "list": list, "index": index});
    let d = c.ok("lsp.describe", item(&r["list"], 1));
    assert_eq!(
        d["documentation"],
        json!({"kind": "markdown", "value": "about **1**"})
    );
    assert_eq!(c.err_code("lsp.describe", item(&r["list"], 9)), "not_found");
    assert_eq!(c.err_code("lsp.describe", item(&json!(99), 0)), "not_found");

    let h = c.ok("lsp.hover", at("pkg/a_é.py", 0, 1));
    assert_eq!(
        h["hover"]["contents"],
        json!({"kind": "markdown", "value": "```python\ndef f()\n```\n\nwords"})
    );
    assert_eq!(h["hover"]["range"]["end"]["character"], 3);
    assert_eq!(
        c.ok("lsp.hover", at("pkg/a_é.py", 1, 0))["hover"],
        Value::Null
    );

    // Only a file of the workspace comes back as one that can be opened.
    let r = c.ok("lsp.definition", at("pkg/a_é.py", 0, 0));
    let targets = r["targets"].as_array().unwrap();
    assert_eq!(
        targets[0],
        json!({"outside": "/usr/lib/python3/json/__init__.py", "position": {"line": 4, "character": 1}})
    );
    assert_eq!(
        targets[1],
        json!({"root": "work", "path": "pkg/b c.py", "position": {"line": 1, "character": 4}})
    );
    assert_eq!(targets[2]["outside"], json!(dir.join("link.py")));
    assert_eq!(targets[3]["outside"], json!(dir.join("gone.py")));

    // Python files that change on disk are reported to it, but not the open
    // one: that text comes from the editor.
    c.ok("fs.watch", json!({"root": "work", "path": "pkg"}));
    std::fs::write(dir.join("pkg/a_é.py"), "y").unwrap();
    std::fs::write(dir.join("pkg/notes.txt"), "n").unwrap();
    std::fs::write(dir.join("pkg/new.py"), "z").unwrap();
    let m = told(&log, |m| m["method"] == "workspace/didChangeWatchedFiles");
    assert_eq!(
        m["params"]["changes"],
        json!([{"uri": format!("{root}/pkg/new.py"), "type": 1}])
    );

    // A page that was loaded again starts with no file open.
    c.ok("lsp.start", work());
    let closed = told(&log, |m| m["method"] == "textDocument/didClose");
    assert_eq!(
        closed["params"]["textDocument"]["uri"],
        opened["params"]["textDocument"]["uri"]
    );
    assert_eq!(c.err_code("lsp.hover", at("pkg/a_é.py", 0, 1)), "not_found");

    // Stopped on request: it ends by itself, and nothing is announced.
    c.ok("lsp.stop", json!({}));
    told(&log, |m| m["ended"] == true);
    assert!(event(&mut c, "lsp.exited", Duration::from_millis(300)).is_none());
    assert_eq!(servers(&mut c).len(), 0);
}

#[test]
fn keeps_to_python_files_of_the_workspace() {
    let (t, mut c, log) = session(&["basedpyright-langserver"], &[]);
    std::fs::write(t.path().join("secret.py"), "").unwrap();
    symlink(t.path().join("secret.py"), t.path().join("work/link.py")).unwrap();
    assert_eq!(c.ok("lsp.start", work())["server"], "basedpyright");
    for (path, code) in [
        ("../secret.py", "outside_workspace"),
        ("/etc/hosts.py", "outside_workspace"),
        ("link.py", "outside_workspace"),
        ("notes.md", "bad_request"),
        ("main.rs", "bad_request"),
        ("", "bad_request"),
    ] {
        open(&mut c, path, "x");
        let e = event(&mut c, "note.error", TIMEOUT).unwrap();
        assert_eq!(
            (&e["method"], &e["code"]),
            (&json!("lsp.open"), &json!(code)),
            "{path}"
        );
        assert_eq!(c.err_code("lsp.hover", at(path, 0, 0)), "not_found");
    }
    assert_eq!(
        c.err_code("lsp.start", json!({"root": "nope"})),
        "not_found"
    );
    let opened = |m: &Value| m["method"] == "textDocument/didOpen";
    assert!(!seen(&log).iter().any(opened));

    // One server for each root.
    open(&mut c, "a.py", "x");
    c.ok("lsp.start", json!({"root": "input"}));
    let asked = json!({"root": "input", "path": "a.py", "position": {"line": 0, "character": 0}});
    assert_eq!(c.err_code("lsp.hover", asked), "not_found");
    assert_eq!(servers(&mut c).len(), 2);

    // The runtime takes them with it when it ends.
    let pids: Vec<i32> = servers(&mut c)
        .iter()
        .map(|p| p["pid"].as_i64().unwrap() as i32)
        .collect();
    c.close_stdin();
    assert_eq!(c.wait_exit(TIMEOUT), Some(0));
    assert!(pids.iter().all(|p| !pid_alive(*p)));
}

#[test]
fn starts_only_what_is_installed_and_allowed() {
    // Nothing is installed: a PATH and a home folder with no server in them.
    let t = workspace();
    let empty = t.path().join("empty");
    std::fs::create_dir(&empty).unwrap();
    let nothing = [("PATH", empty.as_path()), ("HOME", empty.as_path())];
    let mut c = Client::start_env(config(t.path()), &nothing);
    let r = c.ok("lsp.start", work());
    assert_eq!(r["server"], Value::Null);
    assert!(
        r["hint"]
            .as_str()
            .unwrap()
            .contains("pip install basedpyright")
    );
    // The text of files has nobody to go to; a question has no answer.
    open(&mut c, "a.py", "x");
    assert_eq!(c.err_code("lsp.complete", at("a.py", 0, 0)), "not_found");
    assert!(event(&mut c, "note.error", Duration::from_millis(100)).is_none());

    // Where the provider does not allow terminals, none is started.
    let t = workspace();
    let mut cfg = venv(t.path());
    cfg["features"] = json!({"terminal": {"enabled": false, "reason": "not here"}});
    let p = t.path().join("venv/bin/pylsp");
    std::fs::write(&p, "#!/bin/sh\necho ran > \"$SEEN\"\n").unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ran = t.path().join("ran");
    let mut c = Client::start_env(cfg, &[("SEEN", &ran)]);
    assert_eq!(c.err_code("lsp.start", work()), "feature_disabled");
    assert!(!ran.exists());

    // One that cannot start says why, and is not left running.
    let (_t, mut c, _) = session(&[], &[]);
    let p = _t.path().join("venv/bin/basedpyright-langserver");
    std::fs::write(&p, "#!/bin/sh\necho 'node: not found' >&2\nexit 127\n").unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    let e = c.request("lsp.start", work()).unwrap_err();
    assert_eq!(e["code"], "command_failed");
    assert!(
        e["message"].as_str().unwrap().contains("node: not found"),
        "{e}"
    );
    assert!(event(&mut c, "lsp.exited", Duration::from_millis(100)).is_none());
    assert_eq!(servers(&mut c).len(), 0);
}

#[test]
fn stops_when_no_file_has_been_open_for_a_while() {
    let (_t, mut c, log) = session(
        &["basedpyright-langserver"],
        &[("KS_LSP_IDLE_S", Path::new("1"))],
    );
    c.ok("lsp.start", work());
    open(&mut c, "a.py", "x");
    // The check runs every five seconds: with a file open, it finds the
    // server in use.
    std::thread::sleep(Duration::from_secs(6));
    assert_eq!(servers(&mut c).len(), 1);
    let file = json!({"root": "work", "path": "a.py"});
    c.note("lsp.close", file, vec![]);
    told(&log, |m| m["method"] == "textDocument/didClose");
    told(&log, |m| m["ended"] == true);
    assert!(
        event(&mut c, "lsp.exited", Duration::from_millis(300)).is_none(),
        "nobody is using it: nothing to report"
    );
    assert_eq!(servers(&mut c).len(), 0);
    // The next file starts another.
    assert_eq!(c.ok("lsp.start", work())["server"], "basedpyright");
    open(&mut c, "a.py", "x");
    assert!(event(&mut c, "lsp.problems", TIMEOUT).is_some());
}

#[test]
fn bounds_what_a_server_can_send() {
    let (_t, mut c, _) = session(&["basedpyright-langserver"], &[]);
    c.ok("lsp.start", work());
    // One message over the limit is dropped; the server stays in use.
    open(&mut c, "a.py", "BIG");
    assert_eq!(c.err_code("lsp.complete", at("a.py", 0, 0)), "too_large");
    open(&mut c, "a.py", "MANY");
    let r = c.ok("lsp.complete", at("a.py", 0, 0));
    assert_eq!(r["items"].as_array().unwrap().len(), 500);
    assert_eq!(
        r["items"][0]["label"], "item0001",
        "the first ones in the server's order"
    );
    assert_eq!(r["isIncomplete"], true, "typing on asks again");
    let mut most = 0;
    for _ in 0..2 {
        let p = event(&mut c, "lsp.problems", TIMEOUT).unwrap();
        most = most.max(p["problems"].as_array().unwrap().len());
        assert_eq!(p["truncated"], most > 2);
    }
    assert_eq!(most, 1000);

    // Only the latest question of a kind is answered.
    open(&mut c, "a.py", "SLOW");
    for id in ["first", "second"] {
        c.send(Message::Req {
            id: id.into(),
            m: "lsp.complete".into(),
            p: at("a.py", 0, 0),
        });
        std::thread::sleep(Duration::from_millis(100));
    }
    let first = c
        .wait_for(
            |p| matches!(&p.msg, Message::Res { id, .. } if id == "first"),
            TIMEOUT,
        )
        .unwrap();
    let Message::Res { e: Some(e), .. } = first.msg else {
        panic!("{first:?}")
    };
    assert_eq!(e.code, "cancelled");
}

#[test]
fn reports_a_server_that_fails_and_goes_on() {
    let (_t, mut c, log) = session(&["basedpyright-langserver"], &[]);
    for (text, said) in [
        ("CRASH", "MemoryError: no room"),
        ("NOISE", "not a message"),
        ("HANG", "stopped reading"),
    ] {
        c.ok("lsp.start", work());
        open(&mut c, "a.py", text);
        if text == "HANG" {
            told(&log, |m| m["params"]["textDocument"]["text"] == "HANG");
            // More than the pipe and the queue hold.
            for v in 2..400 {
                c.note(
                    "lsp.change",
                    json!({"root": "work", "path": "a.py", "version": v, "changes": [{"text": "y".repeat(2000)}]}),
                    vec![],
                );
            }
        }
        let e = event(&mut c, "lsp.exited", TIMEOUT).unwrap_or_else(|| panic!("{text}"));
        assert_eq!(e["root"], "work");
        assert_eq!(e["server"], "basedpyright");
        assert!(e["message"].as_str().unwrap().contains(said), "{e}");
        assert_eq!(c.err_code("lsp.hover", at("a.py", 0, 0)), "not_found");
        assert_eq!(servers(&mut c).len(), 0);
        c.ok("session.ping", json!({}));
    }
    // Stopped from the Processes panel, it is reported the same way.
    c.ok("lsp.start", work());
    let id = servers(&mut c)[0]["id"].clone();
    c.ok("proc.signal", json!({"id": id, "action": "terminate"}));
    let e = event(&mut c, "lsp.exited", TIMEOUT).unwrap();
    assert!(e["message"].as_str().unwrap().contains("exited"), "{e}");
    assert_eq!(c.ok("lsp.start", work())["server"], "basedpyright");
}

/// The real servers, where they are installed: what the stand-in is told is
/// what they understand, and none of them runs code of the project.
#[test]
fn real_servers_know_the_project() {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let which = |n: &str| {
        std::env::split_paths(&path)
            .map(|d| d.join(n))
            .find(|p| p.exists())
    };
    for program in SERVERS {
        let (Some(real), Some(python)) = (which(program), which("python3")) else {
            eprintln!("{program} is not installed; skipped");
            continue;
        };
        let t = workspace();
        let cfg = venv(t.path());
        symlink(&real, t.path().join("venv/bin").join(program)).unwrap();
        symlink(&python, t.path().join("venv/bin/python")).unwrap();
        let dir = t.path().join("work").canonicalize().unwrap();
        // A module of the project under a name that servers import, and an
        // environment of its own: each leaves a mark if it is run.
        let mark = format!("open({:?}, 'a').write(__name__)\n", dir.join("RAN"));
        for name in ["json.py", "math.py", "black.py", "sitecustomize.py"] {
            std::fs::write(dir.join(name), &mark).unwrap();
        }
        let own = dir.join(".venv/bin");
        std::fs::create_dir_all(&own).unwrap();
        let run = format!("#!/bin/sh\ntouch {:?}\nexit 1\n", dir.join("RAN"));
        std::fs::write(own.join("python"), run).unwrap();
        std::fs::set_permissions(own.join("python"), std::fs::Permissions::from_mode(0o755))
            .unwrap();
        // Settings of the project that name that environment, or are code.
        let settings = r#"{"venvPath": ".", "venv": ".venv", "pythonPath": ".venv/bin/python"}"#;
        std::fs::write(dir.join("pyrightconfig.json"), settings).unwrap();
        std::fs::create_dir(dir.join(".ropeproject")).unwrap();
        std::fs::write(dir.join(".ropeproject/config.py"), &mark).unwrap();
        std::fs::create_dir(dir.join(".jedi")).unwrap();
        let settings = r#"[1, {"environment_path": ".venv/bin/python"}]"#;
        std::fs::write(dir.join(".jedi/project.json"), settings).unwrap();
        std::fs::create_dir(dir.join("proj")).unwrap();
        std::fs::write(
            dir.join("proj/helper.py"),
            "def make_widget(size: int) -> str:\n    \"\"\"Build a *widget*.\"\"\"\n    return 'x' * size\n",
        )
        .unwrap();
        let main = "import os.path\nfrom helper import make_widget\nx: int = make_widget(3)\nprint(x, os.path.join('a'), nam)\nmake_w";
        std::fs::write(dir.join("proj/main.py"), main).unwrap();

        // Only this one is to be found, unless a home folder has another.
        let without = std::env::split_paths(&path)
            .filter(|d| !SERVERS.iter().any(|n| d.join(n).exists()) || d.starts_with("/usr"));
        let without = std::env::join_paths(without).unwrap();
        let mut c = Client::start_env(cfg, &[("PATH", Path::new(&without))]);
        let r = c.ok("lsp.start", work());
        if !program.starts_with(r["server"].as_str().unwrap()) {
            eprintln!("{program}: {} comes first; skipped", r["server"]);
            continue;
        }
        open(&mut c, "proj/main.py", main);

        let r = c.ok("lsp.complete", at("proj/main.py", 4, 6));
        let items = r["items"].as_array().unwrap();
        let label = |i: &Value| i["label"].as_str().unwrap_or("").to_string();
        let i = items
            .iter()
            .position(|i| label(i).starts_with("make_widget"));
        let i = i.unwrap_or_else(|| panic!("{program}: {r}"));
        let ask = json!({"root": "work", "list": r["list"], "index": i});
        let d = c.ok("lsp.describe", ask);
        assert!(
            d["documentation"]["value"]
                .as_str()
                .unwrap()
                .contains("widget"),
            "{program}: {d}"
        );

        let h = c.ok("lsp.hover", at("proj/main.py", 2, 12));
        let text = h["hover"]["contents"]["value"].as_str().unwrap();
        assert!(text.contains("make_widget"), "{program}: {text}");

        let r = c.ok("lsp.definition", at("proj/main.py", 2, 12));
        assert_eq!(
            r["targets"][0],
            json!({"root": "work", "path": "proj/helper.py", "position": {"line": 0, "character": 4}}),
            "{program}"
        );
        let r = c.ok("lsp.definition", at("proj/main.py", 3, 20));
        assert!(
            r["targets"][0]["outside"]
                .as_str()
                .unwrap()
                .contains("path"),
            "{program}: {r}"
        );

        // basedpyright knows types, pylsp (pyflakes) names, jedi syntax.
        let want = match program {
            "basedpyright-langserver" => "\"str\" is not assignable to declared type \"int\"",
            "pylsp" => "undefined name 'nam'",
            _ => "invalid syntax",
        };
        if program.starts_with("jedi") {
            let edit = json!({"root": "work", "path": "proj/main.py", "version": 2, "changes": [{"text": "x = = 1\n"}]});
            c.note("lsp.change", edit, vec![]);
        }
        // pylsp has nothing to report unless pyflakes is installed with it.
        let limit = Duration::from_secs(if program == "pylsp" { 4 } else { 20 });
        let found = loop {
            let Some(p) = event(&mut c, "lsp.problems", limit) else {
                break None;
            };
            let hit = |p: &&Value| p["message"].as_str().unwrap().contains(want);
            if let Some(p) = p["problems"].as_array().unwrap().iter().find(hit) {
                break Some(p.clone());
            }
        };
        match found {
            Some(p) if program.starts_with("jedi") => assert_eq!(p["range"]["start"]["line"], 0),
            Some(p) => assert_eq!(p["severity"], 1, "{p}"),
            None if program == "pylsp" => eprintln!("pylsp: no problems, is pyflakes installed?"),
            None => panic!("{program} never reported {want}"),
        }

        // It ends when it is told to, before it would be killed.
        c.ok("lsp.stop", json!({}));
        std::thread::sleep(Duration::from_millis(1500));
        assert_eq!(servers(&mut c).len(), 0, "{program}");
        assert!(
            !dir.join("RAN").exists(),
            "{program} ran the project's code"
        );
        eprintln!("{program}: ok");
    }
}
