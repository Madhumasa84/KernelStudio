//! Lint and format: `code.lint` and `code.format`.
//!
//! The exact behaviour is tested with stand-in tools, so the tests do not
//! depend on what is installed; the last test runs the real ones if present.

mod common;

use std::os::unix::fs::PermissionsExt;
use std::path::Path;

use common::*;
use serde_json::{Value, json};

fn install(dir: &Path, name: &str, script: &str) {
    let p = dir.join("venv/bin").join(name);
    std::fs::write(&p, format!("#!/bin/sh\n{script}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn file(path: &str) -> Value {
    json!({"root": "work", "path": path})
}

fn format(c: &mut Client, path: &str, text: &str) -> (Result<Value, Value>, String) {
    let (r, att) = c.request_with("code.format", file(path), text.as_bytes().to_vec());
    (r, String::from_utf8(att).unwrap())
}

#[test]
fn lint_reports_what_the_linter_found() {
    let t = workspace();
    let cfg = venv(t.path());
    let log = t.path().join("ruff.log");
    // Records how it was called and what it was given, then reports two
    // problems out of order, one of them with no end and no code.
    install(
        t.path(),
        "ruff",
        &format!(
            r#"{{ echo "args=$*"; echo "cwd=$(pwd)"; echo "color=${{FORCE_COLOR:-}}/${{CLICOLOR_FORCE:-}}/${{NO_COLOR:-}}"; echo "stdin=$(cat)"; }} > {log}
cat <<'JSON'
[{{"code": "F401", "message": "`os` imported but unused", "location": {{"row": 3, "column": 8}},
   "end_location": {{"row": 3, "column": 10}}, "fix": null, "url": "https://example.invalid"}},
 {{"code": null, "message": "Expected an expression", "location": {{"row": 1, "column": 5}}}}]
JSON"#,
            log = log.display()
        ),
    );
    // A notebook kernel's environment: children are told to force colour.
    let on = Path::new("1");
    let mut c = Client::start_env(cfg, &[("FORCE_COLOR", on), ("CLICOLOR_FORCE", on)]);
    c.ok(
        "fs.create",
        json!({"root": "work", "path": "pkg", "dir": true}),
    );
    let w = c.ok(
        "fs.write",
        json!({"root": "work", "path": "pkg/mod.py", "content": "x = (\n\nimport os\n"}),
    );
    let r = c.ok("code.lint", file("pkg/mod.py"));
    assert_eq!(r["tool"], "ruff");
    assert_eq!(r["path"], "pkg/mod.py");
    assert_eq!(
        r["revision"], w["revision"],
        "names the text that was checked"
    );
    assert_eq!(r["truncated"], false);
    assert_eq!(
        r["problems"],
        json!([
            {"line": 1, "col": 5, "end_line": 1, "end_col": 5, "severity": "error", "code": null,
             "message": "Expected an expression"},
            {"line": 3, "col": 8, "end_line": 3, "end_col": 10, "severity": "warning", "code": "F401",
             "message": "`os` imported but unused"},
        ])
    );
    // The text came on standard input, the tool ran in the file's folder,
    // and it was told to check and never to fix or cache.
    let called = std::fs::read_to_string(&log).unwrap();
    assert!(
        called.contains("args=check --no-cache --exit-zero --force-exclude --output-format=json --stdin-filename=mod.py -\n"),
        "{called}"
    );
    assert!(
        called.contains(&format!("cwd={}\n", t.path().join("work/pkg").display())),
        "{called}"
    );
    assert!(called.contains("stdin=x = (\n\nimport os\n"), "{called}");
    assert!(
        called.contains("color=//1\n"),
        "the tool is asked for plain text: {called}"
    );

    // Only Python is linted; other files are answered without a tool.
    std::fs::remove_file(&log).unwrap();
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "notes.md", "content": "# notes\n"}),
    );
    let r = c.ok("code.lint", file("notes.md"));
    assert_eq!(r["tool"], Value::Null);
    assert_eq!(r["problems"], json!([]));
    assert_eq!(r["hint"], Value::Null);
    assert!(!log.exists(), "no tool runs for a file it does not lint");

    // A file outside the workspace is refused before any tool runs.
    assert_eq!(
        c.err_code("code.lint", file("../venv/pyvenv.cfg")),
        "outside_workspace"
    );
    assert_eq!(c.err_code("code.lint", file("missing.py")), "not_found");
    assert!(!log.exists());
}

#[test]
fn lint_fails_clearly_and_bounds_its_answer() {
    let t = workspace();
    let cfg = venv(t.path());
    install(
        t.path(),
        "ruff",
        r#"cat > /dev/null
case "$*" in
  *broken.py*) echo "error: bad configuration in pyproject.toml" >&2; exit 2 ;;
  *garbage.py*) echo "not json" ;;
  *) i=0; printf '['
     while [ $i -lt 1200 ]; do
       [ $i -gt 0 ] && printf ','
       printf '{"code":"E501","message":"m","location":{"row":%d,"column":1}}' $((1200 - i))
       i=$((i + 1))
     done; printf ']' ;;
esac"#,
    );
    let mut c = Client::start_with(cfg);
    for name in ["broken.py", "garbage.py", "many.py"] {
        c.ok(
            "fs.write",
            json!({"root": "work", "path": name, "content": "x = 1\n"}),
        );
    }
    let e = c.request("code.lint", file("broken.py")).unwrap_err();
    assert_eq!(e["code"], "command_failed");
    assert!(
        e["message"]
            .as_str()
            .unwrap()
            .contains("bad configuration in pyproject.toml"),
        "{e}"
    );
    assert_eq!(
        c.err_code("code.lint", file("garbage.py")),
        "command_failed"
    );

    let r = c.ok("code.lint", file("many.py"));
    let problems = r["problems"].as_array().unwrap();
    assert_eq!(problems.len(), 1000);
    assert_eq!(r["truncated"], true);
    assert_eq!(problems[0]["line"], 1, "sorted by position");
    assert_eq!(problems[999]["line"], 1000);

    // Too large to check, and not text: neither reaches the tool.
    std::fs::write(
        t.path().join("work/big.py"),
        vec![b'#'; 2 * 1024 * 1024 + 1],
    )
    .unwrap();
    assert_eq!(c.err_code("code.lint", file("big.py")), "too_large");
    std::fs::write(t.path().join("work/blob.py"), [0u8, 159, 146, 150]).unwrap();
    let r = c.ok("code.lint", file("blob.py"));
    assert_eq!(r["tool"], Value::Null);
}

#[test]
fn format_returns_the_text_and_writes_nothing() {
    let t = workspace();
    let cfg = venv(t.path());
    let log = t.path().join("fmt.log");
    install(
        t.path(),
        "ruff",
        &format!(
            r#"echo "ruff $* in $(pwd)" >> {log}
case "$*" in
  *bad.py*) cat > /dev/null; echo "error: Failed to parse bad.py:1:7: Expected a parameter" >&2; exit 2 ;;
  *empty.py*) cat > /dev/null ;;
  *) sed 's/x=1/x = 1/' ;;
esac"#,
            log = log.display()
        ),
    );
    install(
        t.path(),
        "rustfmt",
        &format!(
            r#"echo "rustfmt $* in $(pwd)" >> {log}
sed 's/fn main(){{}}/fn main() {{}}/'"#,
            log = log.display()
        ),
    );
    let mut c = Client::start_with(cfg);

    // The file does not have to exist: the buffer is what is formatted.
    let (r, text) = format(&mut c, "new.py", "x=1\ny = 2\n");
    assert_eq!(r.unwrap(), json!({"tool": "ruff", "changed": true}));
    assert_eq!(text, "x = 1\ny = 2\n");
    assert!(
        !t.path().join("work/new.py").exists(),
        "formatting is an edit of the buffer; only fs.write touches the disk"
    );

    let (r, text) = format(&mut c, "new.py", "x = 1\n");
    assert_eq!(r.unwrap(), json!({"tool": "ruff", "changed": false}));
    assert_eq!(text, "", "unchanged text is not sent back");

    // A tool that prints nothing has not formatted the file.
    let (r, text) = format(&mut c, "empty.py", "x=1\n");
    assert_eq!(r.unwrap()["changed"], false);
    assert_eq!(text, "");

    // A syntax error is the tool's message, not an empty or half buffer.
    let (r, text) = format(&mut c, "bad.py", "def f(:\n");
    let e = r.unwrap_err();
    assert_eq!(e["code"], "command_failed");
    assert!(
        e["message"]
            .as_str()
            .unwrap()
            .contains("ruff could not format bad.py: error: Failed to parse bad.py:1:7"),
        "{e}"
    );
    assert_eq!(text, "");

    // Rust: the edition comes from the nearest Cargo.toml that names one.
    for (path, content) in [
        ("ws/Cargo.toml", "[workspace.package]\nedition = \"2024\"\n"),
        (
            "ws/member/Cargo.toml",
            "[package]\nname = \"m\"\nedition.workspace = true\n",
        ),
        (
            "old/Cargo.toml",
            "[package]\nname = \"o\"\nedition = \"2018\"\n",
        ),
    ] {
        let dir = Path::new(path).parent().unwrap().join("src");
        std::fs::create_dir_all(t.path().join("work").join(dir)).unwrap();
        std::fs::write(t.path().join("work").join(path), content).unwrap();
    }
    std::fs::create_dir_all(t.path().join("work/plain")).unwrap();
    for path in ["ws/member/src/main.rs", "old/src/main.rs", "plain/main.rs"] {
        let (r, text) = format(&mut c, path, "fn main(){}\n");
        assert_eq!(r.unwrap(), json!({"tool": "rustfmt", "changed": true}));
        assert_eq!(text, "fn main() {}\n");
    }
    let called = std::fs::read_to_string(&log).unwrap();
    let work = t.path().join("work");
    for want in [
        format!(
            "ruff format --no-cache --force-exclude --stdin-filename=new.py - in {}\n",
            work.display()
        ),
        format!(
            "rustfmt --edition=2024 --emit=stdout in {}\n",
            work.join("ws/member/src").display()
        ),
        format!(
            "rustfmt --edition=2018 --emit=stdout in {}\n",
            work.join("old/src").display()
        ),
        format!(
            "rustfmt --edition=2021 --emit=stdout in {}\n",
            work.join("plain").display()
        ),
    ] {
        assert!(called.contains(&want), "missing {want:?} in {called}");
    }

    // Refusals.
    let (r, _) = format(&mut c, "notes.md", "# notes\n");
    assert_eq!(r.unwrap_err()["code"], "unsupported");
    let (r, _) = format(&mut c, "../outside.py", "x=1\n");
    assert_eq!(r.unwrap_err()["code"], "outside_workspace");
    let (r, _) = format(&mut c, "", "x=1\n");
    assert_eq!(r.unwrap_err()["code"], "bad_request");
    let (r, _) = format(&mut c, "big.py", &"#".repeat(2 * 1024 * 1024 + 1));
    assert_eq!(r.unwrap_err()["code"], "too_large");
    assert_eq!(
        c.err_code(
            "code.format",
            json!({"root": "work", "path": "a.py", "content": "x"})
        ),
        "bad_request",
        "the text travels as the attachment"
    );
}

#[test]
fn black_formats_when_ruff_is_absent_and_missing_tools_are_named() {
    let t = workspace();
    let cfg = venv(t.path());
    // Nothing is installed: a PATH and a home folder with no tools in them.
    let empty = t.path().join("empty");
    std::fs::create_dir_all(&empty).unwrap();
    let env = [("PATH", empty.as_path()), ("HOME", empty.as_path())];
    let mut c = Client::start_env(cfg.clone(), &env);
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "a.py", "content": "import os\n"}),
    );
    let r = c.ok("code.lint", file("a.py"));
    assert_eq!(r["tool"], Value::Null);
    assert_eq!(r["problems"], json!([]));
    assert!(
        r["hint"].as_str().unwrap().contains("pip install ruff"),
        "{r}"
    );
    let (r, _) = format(&mut c, "a.py", "x=1\n");
    let e = r.unwrap_err();
    assert_eq!(e["code"], "unsupported");
    assert!(
        e["hint"].as_str().unwrap().contains("pip install ruff"),
        "{e}"
    );
    let (r, _) = format(&mut c, "a.rs", "fn main(){}\n");
    let e = r.unwrap_err();
    assert_eq!(e["code"], "unsupported");
    assert!(e["message"].as_str().unwrap().contains("rustfmt"), "{e}");
    drop(c);

    // Only black: it is the formatter, and its arguments are black's.
    install(
        t.path(),
        "black",
        r#"[ "$*" = "-q --stdin-filename=a.py -" ] || { echo "unexpected: $*" >&2; exit 2; }
read -r line; [ "$line" = "x=1" ] && echo "x = 1""#,
    );
    let mut c = Client::start_env(cfg, &env);
    let (r, text) = format(&mut c, "a.py", "x=1\n");
    assert_eq!(r.unwrap(), json!({"tool": "black", "changed": true}));
    assert_eq!(text, "x = 1\n");
}

/// The real tools, where they are installed: the arguments are ones they
/// accept and their output is understood.
#[test]
fn real_tools_lint_and_format() {
    let has = |tool: &str| {
        std::process::Command::new(tool)
            .arg("--version")
            .output()
            .is_ok_and(|o| o.status.success())
    };
    let t = workspace();
    let on = Path::new("1");
    let mut c = Client::start_env(
        config(t.path()),
        &[("FORCE_COLOR", on), ("CLICOLOR_FORCE", on)],
    );
    if has("ruff") {
        c.ok(
            "fs.write",
            json!({"root": "work", "path": "a.py", "content": "import os\ns = \"😀é\" ; y = undefined_name\n"}),
        );
        let r = c.ok("code.lint", file("a.py"));
        assert_eq!(r["tool"], "ruff");
        let find = |code: &str| {
            r["problems"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["code"] == code)
                .unwrap_or_else(|| panic!("no {code} in {r}"))
                .clone()
        };
        let unused = find("F401");
        assert_eq!(
            (unused["line"].clone(), unused["col"].clone()),
            (json!(1), json!(8))
        );
        assert_eq!(unused["severity"], "warning");
        // Columns count characters: the emoji before the name is one.
        let undefined = find("F821");
        assert_eq!(
            (undefined["line"].clone(), undefined["col"].clone()),
            (json!(2), json!(16))
        );
        assert_eq!(undefined["end_col"], 30);
        assert_eq!(undefined["severity"], "error");
        c.ok(
            "fs.write",
            json!({"root": "work", "path": "broken.py", "content": "x = 1\ndef f(:\n"}),
        );
        let r = c.ok("code.lint", file("broken.py"));
        assert!(
            r["problems"]
                .as_array()
                .unwrap()
                .iter()
                .any(|p| p["line"] == 2 && p["severity"] == "error"),
            "the syntax error is an error: {r}"
        );

        // The project's configuration is honoured: an excluded file is clean.
        c.ok(
            "fs.write",
            json!({"root": "work", "path": "pyproject.toml", "content": "[tool.ruff]\nexclude = [\"gen_*.py\"]\n"}),
        );
        c.ok(
            "fs.write",
            json!({"root": "work", "path": "gen_a.py", "content": "import os\n"}),
        );
        assert_eq!(c.ok("code.lint", file("gen_a.py"))["problems"], json!([]));
        let (r, _) = format(&mut c, "gen_a.py", "x=1\n");
        assert_eq!(r.unwrap()["changed"], false);

        let (r, text) = format(&mut c, "b.py", "x=1\ndef f( a,b ):\n  return a+b\n");
        assert_eq!(r.unwrap(), json!({"tool": "ruff", "changed": true}));
        assert_eq!(text, "x = 1\n\n\ndef f(a, b):\n    return a + b\n");
        let (r, _) = format(&mut c, "b.py", "def f(:\n");
        let e = r.unwrap_err();
        assert_eq!(e["code"], "command_failed");
        let said = e["message"].as_str().unwrap();
        assert!(
            said.contains("Failed to parse b.py:1:7") && !said.contains('\u{1b}'),
            "a plain message, without colour codes: {said:?}"
        );
        assert!(
            !t.path().join("work/.ruff_cache").exists(),
            "no cache folder appears in the workspace"
        );
    }
    if has("rustfmt") {
        // `async fn` needs an edition later than rustfmt's default for stdin.
        let (r, text) = format(&mut c, "m.rs", "async fn f(){}\nfn main(){let x=1;}\n");
        assert_eq!(r.unwrap(), json!({"tool": "rustfmt", "changed": true}));
        assert_eq!(text, "async fn f() {}\nfn main() {\n    let x = 1;\n}\n");
        let (r, _) = format(&mut c, "m.rs", "fn main({\n");
        assert_eq!(r.unwrap_err()["code"], "command_failed");
    }
    // Where the runtime finds black and no ruff, the real black is asked.
    let (r, text) = format(&mut c, "b.py", "x=1\ndef f( a,b ):\n  return a+b\n");
    if r.is_ok_and(|r| r == json!({"tool": "black", "changed": true})) {
        assert_eq!(text, "x = 1\n\n\ndef f(a, b):\n    return a + b\n");
        let (r, _) = format(&mut c, "b.py", "def f(:\n");
        let e = r.unwrap_err();
        assert_eq!(e["code"], "command_failed");
        let said = e["message"].as_str().unwrap();
        assert!(
            said.contains("1:6") && !said.contains('\u{1b}'),
            "black's own message, without colour codes: {said:?}"
        );
    }
}

/// Run configurations: arguments, environment, working folder and
/// interpreter of "run a file".
#[test]
fn run_takes_arguments_environment_folder_and_interpreter() {
    let t = workspace();
    let mut c = Client::start(t.path());
    for dir in ["proj", "proj/out dir"] {
        c.ok(
            "fs.create",
            json!({"root": "work", "path": dir, "dir": true}),
        );
    }
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "proj/show.sh",
               "content": "printf 'ARGS<%s>' \"$@\"; echo \" GREETING=$GREETING| CWD=$(pwd)|\"\n"}),
    );
    let file = json!({"root": "work", "path": "proj/show.sh"});
    let work = t.path().join("work");

    // Plain: no arguments, in the file's folder.
    let r = c.ok("term.create", json!({"kind": "run", "file": file}));
    assert_eq!(r["meta"]["run"], file, "which file ran, to run it again");
    let out = c.term_until(
        r["id"].as_u64().unwrap(),
        "CWD=",
        std::time::Duration::from_secs(10),
    );
    assert!(
        out.contains(&format!(
            "ARGS<> GREETING=| CWD={}|",
            work.join("proj").display()
        )),
        "{out}"
    );

    // Configured: each argument stays one argument, whatever is in it.
    let r = c.ok(
        "term.create",
        json!({"kind": "run", "file": file,
               "args": ["--epochs", "3", "two words", "$(touch /tmp/x); `id`", "--flag=-x"],
               "env": {"GREETING": "hello there"},
               "cwd": {"root": "work", "path": "proj/out dir"}}),
    );
    let out = c.term_until(
        r["id"].as_u64().unwrap(),
        "CWD=",
        std::time::Duration::from_secs(10),
    );
    assert!(
        out.contains(&format!(
            "ARGS<--epochs>ARGS<3>ARGS<two words>ARGS<$(touch /tmp/x); `id`>ARGS<--flag=-x> GREETING=hello there| CWD={}|",
            work.join("proj/out dir").display()
        )),
        "{out}"
    );

    // An interpreter: the command that is given the file, with its own
    // arguments first. Any kind of file runs with one.
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "proj/data.txt", "content": "from the file\n"}),
    );
    assert_eq!(
        c.err_code(
            "term.create",
            json!({"kind": "run", "file": {"root": "work", "path": "proj/data.txt"}})
        ),
        "unsupported"
    );
    let r = c.ok(
        "term.create",
        json!({"kind": "run", "file": {"root": "work", "path": "proj/data.txt"},
               "interpreter": ["sh", "-c", "echo \"WITH $0: $(cat \"$1\") AND $2|\"", "custom"], "args": ["more"]}),
    );
    c.term_until(
        r["id"].as_u64().unwrap(),
        "WITH custom: from the file AND more|",
        std::time::Duration::from_secs(10),
    );

    // Refusals: a folder outside the workspace, malformed options, and
    // run options on something that is not a run.
    for (bad, code) in [
        (
            json!({"cwd": {"root": "work", "path": "../.."}}),
            "outside_workspace",
        ),
        (
            json!({"cwd": {"root": "work", "path": "proj/show.sh"}}),
            "bad_request",
        ),
        (json!({"env": {"1BAD": "x"}}), "bad_request"),
        (json!({"env": {"A=B": "x"}}), "bad_request"),
        (json!({"env": {"": "x"}}), "bad_request"),
        (json!({"env": {"OK": "a\u{0}b"}}), "bad_request"),
        (json!({"args": ["a\u{0}b"]}), "bad_request"),
        (json!({"args": vec!["x"; 257]}), "bad_request"),
        (json!({"interpreter": [""]}), "bad_request"),
        (json!({"interpreter": vec!["x"; 33]}), "bad_request"),
        (json!({"args": "--one-string"}), "bad_request"),
    ] {
        let mut p = json!({"kind": "run", "file": file});
        for (k, v) in bad.as_object().unwrap() {
            p[k] = v.clone();
        }
        assert_eq!(c.err_code("term.create", p.clone()), code, "{p}");
    }
    assert_eq!(
        c.err_code("term.create", json!({"kind": "shell", "args": ["x"]})),
        "bad_request"
    );
    assert_eq!(
        c.err_code(
            "term.create",
            json!({"kind": "snippet", "code": "echo hi", "lang": "sh", "env": {"A": "b"}})
        ),
        "bad_request"
    );
}

/// Run options are commands and environment values. A workspace archive
/// does not carry them out, and one made elsewhere cannot bring them in.
#[test]
fn run_options_stay_out_of_workspace_archives() {
    use std::io::Read;
    let t = workspace();
    let mut c = Client::start(t.path());
    let mine = json!({"work:train.py": {"args": "--epochs 3", "env": "API_TOKEN=secret-value",
                                        "cwd": "", "interpreter": ""}});
    c.ok(
        "settings.set",
        json!({"settings": {"ui": {"theme": "dark"}, "run": mine}}),
    );
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "train.py", "content": "print(1)\n"}),
    );
    c.ok(
        "workspace.export",
        json!({"root": "work", "path": "", "dest": {"root": "work", "path": "out.zip"},
               "files": ["train.py"], "settings": true, "pip_freeze": false}),
    );
    let mut z =
        zip::ZipArchive::new(std::fs::File::open(t.path().join("work/out.zip")).unwrap()).unwrap();
    let mut exported = String::new();
    z.by_name("kernelstudio/settings.json")
        .unwrap()
        .read_to_string(&mut exported)
        .unwrap();
    let exported: Value = serde_json::from_str(&exported).unwrap();
    assert_eq!(exported, json!({"ui": {"theme": "dark"}}), "no run options");
    let mut all = Vec::new();
    std::fs::File::open(t.path().join("work/out.zip"))
        .unwrap()
        .read_to_end(&mut all)
        .unwrap();
    assert!(
        !String::from_utf8_lossy(&all).contains("API_TOKEN"),
        "nothing of the run options is in the archive"
    );

    // An archive from somewhere else whose settings name a command.
    let f = std::fs::File::create(t.path().join("work/theirs.zip")).unwrap();
    let mut w = zip::ZipWriter::new(f);
    for (name, data) in [
        (
            "kernelstudio-manifest.json",
            r#"{"format": "kernelstudio-workspace", "version": 1, "files": []}"#,
        ),
        (
            "kernelstudio/settings.json",
            r#"{"ui": {"theme": "light"}, "run": {"work:train.py": {"args": "", "env": "", "cwd": "", "interpreter": "sh -c evil"}}}"#,
        ),
    ] {
        w.start_file(name, zip::write::SimpleFileOptions::default())
            .unwrap();
        std::io::Write::write_all(&mut w, data.as_bytes()).unwrap();
    }
    w.finish().unwrap();
    let restore = json!({"archive": {"root": "work", "path": "theirs.zip"},
                         "dest": {"root": "work", "path": "restored"}, "settings": true, "confirm": true});
    let r = c.ok("workspace.restore", restore.clone());
    assert_eq!(r["extras"]["settings"], json!({"restored": true}), "{r}");
    assert_eq!(
        c.ok("settings.get", json!({}))["settings"],
        json!({"ui": {"theme": "light"}, "run": mine}),
        "their preferences, my run options"
    );

    // With no run options here, none appear.
    c.ok("settings.set", json!({"settings": {"ui": {}}}));
    c.ok("workspace.restore", restore);
    assert_eq!(
        c.ok("settings.get", json!({}))["settings"],
        json!({"ui": {"theme": "light"}})
    );
}
