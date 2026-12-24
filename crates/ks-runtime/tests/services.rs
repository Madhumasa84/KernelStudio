//! End-to-end tests of the higher-level services: git, agents, data,
//! experiments, workspace export/restore, templates and resources.

mod common;

use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::time::Duration;

use common::*;
use ks_protocol::Message;
use serde_json::{Value, json};

fn git(dir: &std::path::Path, args: &[&str]) -> std::process::Output {
    std::process::Command::new("git")
        .current_dir(dir)
        .args(args)
        .output()
        .unwrap()
}

#[test]
fn git_workflow_and_injection_guards() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let repo = json!({"root": "work", "path": "repo"});
    c.ok(
        "fs.create",
        json!({"root": "work", "path": "repo", "dir": true}),
    );
    assert_eq!(c.ok("git.status", repo.clone())["repo"], false);
    c.ok("git.init", repo.clone());
    c.ok(
        "git.set_identity",
        json!({"root": "work", "path": "repo", "name": "Test", "email": "test@example.com"}),
    );
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "repo/a.txt", "content": "one\n"}),
    );
    let st = c.ok("git.status", repo.clone());
    assert_eq!(st["files"][0]["path"], "a.txt");
    assert_eq!(st["files"][0]["untracked"], true);

    // Paths are literal pathspecs placed after `--`.
    c.ok(
        "git.stage",
        json!({"root": "work", "path": "repo", "paths": ["a.txt"]}),
    );
    let r = c.ok(
        "git.commit",
        json!({"root": "work", "path": "repo", "message": "first\n\n$(touch /tmp/x)"}),
    );
    assert_eq!(r["commits"][0]["subject"], "first");
    assert_eq!(
        c.ok(
            "git.show",
            json!({"root": "work", "path": "repo", "rev": "HEAD", "file": "a.txt"})
        )["content"],
        "one\n"
    );

    // Status paths are relative to the repository top level; staging them
    // must work even when the panel was opened on a subdirectory.
    c.ok(
        "fs.create",
        json!({"root": "work", "path": "repo/sub", "dir": true}),
    );
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "repo/sub/b.txt", "content": "b\n"}),
    );
    let sub = json!({"root": "work", "path": "repo/sub"});
    let st = c.ok("git.status", sub.clone());
    assert_eq!(st["files"][0]["path"], "sub/b.txt");
    c.ok(
        "git.stage",
        json!({"root": "work", "path": "repo/sub", "paths": ["sub/b.txt"]}),
    );
    assert_eq!(c.ok("git.status", sub.clone())["files"][0]["index"], "A");
    c.ok(
        "git.unstage",
        json!({"root": "work", "path": "repo/sub", "paths": ["sub/b.txt"]}),
    );
    assert_eq!(c.ok("git.status", sub)["files"][0]["untracked"], true);
    c.ok(
        "fs.delete",
        json!({"root": "work", "path": "repo/sub", "confirm": true}),
    );

    c.ok(
        "fs.write",
        json!({"root": "work", "path": "repo/a.txt", "content": "two\n", "force": true}),
    );
    let d = c.ok(
        "git.diff",
        json!({"root": "work", "path": "repo", "file": "a.txt"}),
    );
    assert!(d["diff"].as_str().unwrap().contains("+two"));

    // Branch names that could be parsed as options or are invalid refs.
    for bad in ["--orphan", "-b", "a b", "a..b", "x~1"] {
        assert_eq!(
            c.err_code(
                "git.create_branch",
                json!({"root": "work", "path": "repo", "branch": bad})
            ),
            "bad_request",
            "{bad}"
        );
    }
    let st = c.ok(
        "git.create_branch",
        json!({"root": "work", "path": "repo", "branch": "feature/x"}),
    );
    assert_eq!(st["branch"]["head"], "feature/x");
    let b = c.ok("git.branches", repo.clone());
    assert!(
        b["branches"]
            .as_array()
            .unwrap()
            .iter()
            .any(|b| b["name"] == "feature/x" && b["current"] == true)
    );

    // Destructive and remote operations need explicit confirmation.
    let discard = json!({"root": "work", "path": "repo", "paths": ["a.txt"]});
    assert_eq!(
        c.err_code("git.discard", discard.clone()),
        "confirmation_required"
    );
    assert_eq!(
        c.err_code("git.push", repo.clone()),
        "confirmation_required"
    );
    assert_eq!(
        c.err_code("git.pull", repo.clone()),
        "confirmation_required"
    );
    for url in [
        "ext::sh -c touch% /tmp/pwned",
        "--upload-pack=touch /tmp/x",
        "file:///etc",
        "/etc",
    ] {
        let code = c.err_code(
            "git.clone",
            json!({"root": "work", "url": url, "confirm": true}),
        );
        assert_eq!(code, "bad_request", "{url}");
    }
    let mut d2 = discard.clone();
    d2["confirm"] = json!(true);
    c.ok("git.discard", d2);
    assert_eq!(
        std::fs::read_to_string(t.path().join("work/repo/a.txt")).unwrap(),
        "one\n"
    );

    // A hostile repository config must not run programs when the IDE merely
    // refreshes status.
    let marker = t.path().join("fsmonitor-ran");
    let hook = t.path().join("hook.sh");
    std::fs::write(&hook, format!("#!/bin/sh\ntouch {}\n", marker.display())).unwrap();
    std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755)).unwrap();
    let rd = t.path().join("work/repo");
    git(&rd, &["config", "core.fsmonitor", hook.to_str().unwrap()]);
    git(&rd, &["status"]);
    assert!(
        marker.exists(),
        "sanity: plain git status runs the fsmonitor hook"
    );
    std::fs::remove_file(&marker).unwrap();
    c.ok("git.status", repo.clone());
    c.ok("git.diff", repo.clone());
    assert!(
        !marker.exists(),
        "KernelStudio's git.status must not run core.fsmonitor"
    );
    git(&rd, &["config", "--unset", "core.fsmonitor"]);

    // Worktrees for parallel agents live next to the repository.
    let w = c.ok(
        "git.worktree_add",
        json!({"root": "work", "path": "repo", "branch": "agent-1"}),
    );
    assert_eq!(w["rel"], ".ks-worktrees/repo-agent-1");
    assert!(
        t.path()
            .join("work/.ks-worktrees/repo-agent-1/a.txt")
            .exists()
    );
    let l = c.ok("git.worktree_list", repo.clone());
    assert_eq!(l["worktrees"].as_array().unwrap().len(), 2);
    assert_eq!(
        c.err_code(
            "git.worktree_add",
            json!({"root": "work", "path": "repo", "branch": "agent-1"})
        ),
        "already_exists",
        "worktree folder already exists"
    );
}

#[test]
fn agents_custom_launch_stop_and_install_confirmation() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let list = c.ok("agents.list", json!({}));
    let ids: Vec<&str> = list["agents"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| a["id"].as_str().unwrap())
        .collect();
    for id in ["claude", "codex", "gemini", "opencode", "aider"] {
        assert!(ids.contains(&id), "{id}");
    }
    assert_eq!(
        c.err_code("agents.install", json!({"agent": "codex"})),
        "confirmation_required"
    );
    assert_eq!(
        c.err_code(
            "agents.launch",
            json!({"agent": "nope", "cwd": {"root": "work"}})
        ),
        "not_found"
    );
    assert_eq!(
        c.err_code("settings.set", json!({"settings": {"agents": {"custom": [{"id": "Bad", "name": "x", "command": ["cat"]}]}}})),
        "bad_request"
    );
    c.ok("settings.set", json!({"settings": {"agents": {"custom": [{"id": "echo", "name": "Echo agent", "command": ["cat"]}]}}}));
    let list = c.ok("agents.list", json!({}));
    let echo = list["agents"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "echo")
        .unwrap()
        .clone();
    assert_eq!(echo["installed"], true);
    assert_eq!(echo["custom"], true);

    let info = c.ok(
        "agents.launch",
        json!({"agent": "echo", "cwd": {"root": "work"}}),
    );
    let id = info["id"].as_u64().unwrap();
    assert_eq!(info["kind"], "agent");
    c.note("term.input", json!({"id": id}), b"hello-agent\n".to_vec());
    c.term_until(id, "hello-agent", Duration::from_secs(10));
    assert_eq!(
        c.ok("agents.sessions", json!({}))["sessions"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    c.ok("agents.stop", json!({"terminal": id}));
    let ev = c.wait_for(
        |p| matches!(&p.msg, Message::Evt { e, p } if e == "agent.exited" && p["terminal"] == id),
        Duration::from_secs(10),
    );
    assert!(ev.is_some(), "agent.exited event");
}

#[test]
fn data_previews_are_sampled_and_confined() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let v = c.ok(
        "data.preview",
        json!({"root": "input", "path": "dataset/train.csv"}),
    );
    assert_eq!(v["columns"][0]["name"], "a");
    assert_eq!(v["columns"][0]["type"], "integer");
    std::fs::write(
        t.path().join("work/x.jsonl"),
        "{\"q\": \"hi\", \"n\": 1}\n{\"q\": \"yo\", \"n\": 2.5}\n",
    )
    .unwrap();
    let v = c.ok("data.preview", json!({"root": "work", "path": "x.jsonl"}));
    let n = v["columns"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["name"] == "n")
        .unwrap();
    assert_eq!(n["type"], "float");
    assert_eq!(v["rows"].as_array().unwrap().len(), 2);
    assert_eq!(
        c.err_code(
            "data.preview",
            json!({"root": "work", "path": "../input/dataset/train.csv"})
        ),
        "outside_workspace"
    );
    assert_eq!(
        c.err_code("data.preview", json!({"root": "work", "path": "x.bin"})),
        "unsupported"
    );
    let s = c.ok("data.sources", json!({}));
    assert_eq!(s["sources"][0]["path"], "dataset");
    assert_eq!(s["sources"][0]["files"], 1);
    // Adapter calls are allowlisted.
    assert_eq!(
        c.err_code("adapter.query", json!({"adapter": "os", "op": "system"})),
        "bad_request"
    );
    assert_eq!(
        c.err_code(
            "jobs.start",
            json!({"adapter": "hub", "op": "download", "args": {}})
        ),
        "confirmation_required"
    );
}

#[test]
fn cancelled_job_reports_the_signal_that_stopped_it() {
    let t = workspace();
    // Stands in for the Python adapter: a download that never finishes.
    let fake = t.path().join("fake-python");
    std::fs::write(&fake, "#!/bin/sh\nexec sleep 30\n").unwrap();
    std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
    let mut cfg = config(t.path());
    cfg["python"] = json!(fake);
    let mut c = Client::start_with(cfg);
    let job = c.ok(
        "jobs.start",
        json!({"adapter": "hub", "op": "download", "args": {"repo_id": "a/b"}, "confirm": true}),
    );
    assert_eq!(job["state"], "running");
    assert_eq!(
        c.ok("jobs.cancel", json!({"id": job["id"]}))["state"],
        "cancelled"
    );
    let deadline = std::time::Instant::now() + Duration::from_secs(10);
    let p = loop {
        let list = c.ok("proc.list", json!({}));
        let p = list["processes"]
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["owner"]["job"] == job["id"])
            .cloned()
            .expect("the job's process is listed");
        if p["state"] == "exited" {
            break p;
        }
        assert!(
            std::time::Instant::now() < deadline,
            "job process never exited"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    // Terminate sends SIGHUP first (see proc.rs), which ends `sleep`.
    assert_eq!(p["signal"], "Hangup", "{p}");
    assert!(p["exit_code"].is_null(), "{p}");
    assert_eq!(
        c.ok("jobs.list", json!({}))["jobs"][0]["state"],
        "cancelled"
    );
}

fn seed_experiments(data_dir: &std::path::Path) {
    std::fs::create_dir_all(data_dir).unwrap();
    let schema = include_str!("../../../python/kernelstudio/experiments_schema.sql");
    let db = rusqlite::Connection::open(data_dir.join("experiments.db")).unwrap();
    db.execute_batch(schema).unwrap();
    db.execute_batch(
        "INSERT INTO experiments(name, created_at) VALUES ('rl-training', 1.0);
         INSERT INTO runs(id, experiment_id, name, status, started_at, params, pid)
             VALUES ('run-a', 1, 'baseline', 'completed', 10.0, '{\"lr\": 0.1}', NULL),
                    ('run-b', 1, 'crashed', 'running', 20.0, '{\"lr\": 0.2}', 999999999);
         INSERT INTO metrics VALUES ('run-a', 'loss', 1, 0.5, 11.0), ('run-a', 'loss', 2, 0.25, 12.0),
                                    ('run-a', 'reward', 1, 120.5, 11.0), ('run-b', 'loss', 1, 0.9, 21.0);
         INSERT INTO artifacts(run_id, kind, name, uri, revision, ts)
             VALUES ('run-a', 'model', 'gpt2', 'hf://gpt2', 'abc123', 12.0);",
    )
    .unwrap();
}

#[test]
fn experiments_query_compare_export_and_delete() {
    let t = workspace();
    seed_experiments(&t.path().join("data"));
    let mut c = Client::start(t.path());
    let l = c.ok("exp.list", json!({}));
    assert_eq!(l["experiments"][0]["name"], "rl-training");
    assert_eq!(l["experiments"][0]["runs"], 2);
    let r = c.ok("exp.runs", json!({"experiment": "rl-training"}));
    let runs = r["runs"].as_array().unwrap();
    let b = runs.iter().find(|r| r["id"] == "run-b").unwrap();
    assert_eq!(b["status"], "interrupted", "dead writer process");
    let a = runs.iter().find(|r| r["id"] == "run-a").unwrap();
    assert_eq!(a["metrics"]["loss"]["last"], 0.25);
    let m = c.ok(
        "exp.metrics",
        json!({"run_ids": ["run-a", "run-b"], "keys": ["loss"]}),
    );
    assert_eq!(m["series"].as_array().unwrap().len(), 2);
    let e = c.ok(
        "exp.export",
        json!({"format": "csv", "dest": {"root": "work", "path": "out/metrics.csv"}}),
    );
    assert_eq!(e["runs"], 2);
    let csv = std::fs::read_to_string(t.path().join("work/out/metrics.csv")).unwrap();
    assert!(csv.starts_with("experiment,run_id"));
    assert!(csv.contains("rl-training,run-a,baseline,completed,reward,1,120.5"));
    c.ok("exp.export", json!({"format": "json", "run_ids": ["run-a"], "dest": {"root": "work", "path": "out/a.json"}}));
    let j: Value =
        serde_json::from_slice(&std::fs::read(t.path().join("work/out/a.json")).unwrap()).unwrap();
    assert_eq!(j["runs"][0]["artifacts"][0]["revision"], "abc123");
    assert_eq!(
        c.err_code(
            "exp.export",
            json!({"format": "csv", "dest": {"root": "work", "path": "out/metrics.csv"}})
        ),
        "conflict",
        "exports never overwrite silently"
    );
    assert_eq!(
        c.err_code("exp.delete_run", json!({"run_id": "run-b"})),
        "confirmation_required"
    );
    c.ok(
        "exp.delete_run",
        json!({"run_id": "run-b", "confirm": true}),
    );
    assert_eq!(
        c.ok("exp.runs", json!({}))["runs"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn workspace_export_excludes_credentials_and_restores_safely() {
    let t = workspace();
    let w = t.path().join("work/proj");
    for (p, content) in [
        ("src/main.py", "print('hi')\n"),
        ("requirements.txt", "numpy\n"),
        (".env", "OPENAI_API_KEY=abc\n"),
        (".env.example", "OPENAI_API_KEY=\n"),
        (
            "notes.txt",
            "my key sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345\n",
        ),
        ("node_modules/x/index.js", "module.exports = 1\n"),
        ("model.safetensors", "weights"),
        (
            ".git/config",
            "[remote \"origin\"]\n url = https://user:token@github.com/x/y\n",
        ),
        (".codex/auth.json", "{}"),
        ("deploy/id_ed25519", "key"),
    ] {
        let p = w.join(p);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, content).unwrap();
    }
    std::os::unix::fs::symlink("/etc/passwd", w.join("passwd-link")).unwrap();
    seed_experiments(&t.path().join("data"));
    let mut c = Client::start(t.path());

    let plan = c.ok("workspace.plan", json!({"root": "work", "path": "proj"}));
    let status = |p: &str| -> String {
        plan["files"]
            .as_array()
            .unwrap()
            .iter()
            .find(|f| f["path"] == p)
            .map(|f| f["status"].as_str().unwrap().to_string())
            .unwrap_or_else(|| "absent".into())
    };
    assert_eq!(status("src/main.py"), "include");
    assert_eq!(status(".env"), "blocked");
    assert_eq!(status(".env.example"), "include");
    assert_eq!(status("notes.txt"), "secret");
    assert_eq!(status("model.safetensors"), "optional");
    assert_eq!(status("deploy/id_ed25519"), "blocked");
    assert_eq!(status("passwd-link"), "skip");
    assert_eq!(
        status(".git/config"),
        "absent",
        "blocked directories are not descended into"
    );
    let dirs: Vec<&str> = plan["skipped_dirs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["path"].as_str().unwrap())
        .collect();
    assert!(dirs.contains(&".git") && dirs.contains(&"node_modules") && dirs.contains(&".codex"));
    assert_eq!(plan["experiments"]["runs"], 2);

    // A hand-written list that asks for everything still cannot include
    // credentials or unacknowledged secrets.
    let everything = json!([
        "src/main.py",
        "requirements.txt",
        ".env",
        ".env.example",
        "notes.txt",
        "model.safetensors",
        ".git/config",
        ".codex/auth.json",
        "deploy/id_ed25519",
        "passwd-link",
        "node_modules/x/index.js",
        "../outside.txt"
    ]);
    assert_eq!(
        c.err_code("workspace.export", json!({"root": "work", "path": "proj", "dest": {"root": "work", "path": "ws.zip"}, "files": everything, "pip_freeze": false})),
        "outside_workspace"
    );
    let mut files = everything.clone();
    files.as_array_mut().unwrap().pop();
    let r = c.ok(
        "workspace.export",
        json!({"root": "work", "path": "proj", "dest": {"root": "work", "path": "ws.zip"}, "files": files,
               "experiments": true, "settings": true, "pip_freeze": false}),
    );
    assert_eq!(r["files"], 4, "{r}");
    let mut names = Vec::new();
    let mut z =
        zip::ZipArchive::new(std::fs::File::open(t.path().join("work/ws.zip")).unwrap()).unwrap();
    for i in 0..z.len() {
        names.push(z.by_index(i).unwrap().name().unwrap().to_string());
    }
    for must in [
        "files/src/main.py",
        "files/.env.example",
        "files/model.safetensors",
        "kernelstudio/experiments.db",
        "kernelstudio-manifest.json",
    ] {
        assert!(names.contains(&must.to_string()), "{must} in {names:?}");
    }
    for never in [
        ".env",
        "notes.txt",
        "config",
        "auth.json",
        "id_ed25519",
        "passwd-link",
        "index.js",
    ] {
        assert!(
            !names.iter().any(|n| n.ends_with(&format!("/{never}"))),
            "{never} leaked: {names:?}"
        );
    }
    let mut m = String::new();
    z.by_name("kernelstudio-manifest.json")
        .unwrap()
        .read_to_string(&mut m)
        .unwrap();
    assert!(m.contains("Live GPU memory"));
    assert!(!m.contains("token@github"));

    // Acknowledging a flagged file includes it.
    c.ok(
        "workspace.export",
        json!({"root": "work", "path": "proj", "dest": {"root": "work", "path": "ack.zip"}, "files": ["notes.txt"],
               "allow_flagged": ["notes.txt"], "pip_freeze": false}),
    );

    // Restore into a fresh folder.
    let rp = c.ok("workspace.restore_plan", json!({"archive": {"root": "work", "path": "ws.zip"}, "dest": {"root": "work", "path": "restored"}}));
    assert!(
        rp["files"]
            .as_array()
            .unwrap()
            .iter()
            .all(|f| f["state"] == "new")
    );
    let restore = json!({"archive": {"root": "work", "path": "ws.zip"}, "dest": {"root": "work", "path": "restored"}});
    let r = c.ok("workspace.restore", restore.clone());
    assert_eq!(r["written"], 4);
    assert_eq!(
        std::fs::read_to_string(t.path().join("work/restored/src/main.py")).unwrap(),
        "print('hi')\n"
    );
    let r = c.ok("workspace.restore", restore.clone());
    assert_eq!(r["unchanged"], 4);
    std::fs::write(t.path().join("work/restored/src/main.py"), "edited\n").unwrap();
    let r = c.ok("workspace.restore", restore.clone());
    assert_eq!(r["conflicts"][0], "src/main.py");
    assert_eq!(
        std::fs::read_to_string(t.path().join("work/restored/src/main.py")).unwrap(),
        "edited\n",
        "never overwritten silently"
    );
    let mut ow = restore.clone();
    ow["overwrite"] = json!(true);
    assert_eq!(
        c.err_code("workspace.restore", ow.clone()),
        "confirmation_required"
    );
    ow["confirm"] = json!(true);
    assert_eq!(c.ok("workspace.restore", ow)["written"], 1);

    // Experiments merge into an empty tracker.
    std::fs::remove_file(t.path().join("data/experiments.db")).unwrap();
    let mut ex = restore.clone();
    ex["experiments"] = json!(true);
    let r = c.ok("workspace.restore", ex.clone());
    assert_eq!(r["extras"]["experiments"]["runs_added"], 2);
    let r = c.ok("workspace.restore", ex);
    assert_eq!(
        r["extras"]["experiments"]["runs_added"], 0,
        "merging twice adds nothing"
    );
    assert_eq!(
        c.ok("exp.runs", json!({}))["runs"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
}

#[test]
fn restore_rejects_hostile_archives() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let write_zip = |name: &str, entries: &[(&str, &[u8])]| {
        let f = std::fs::File::create(t.path().join("work").join(name)).unwrap();
        let mut z = zip::ZipWriter::new(f);
        for (n, d) in entries {
            z.start_file(*n, zip::write::SimpleFileOptions::default())
                .unwrap();
            std::io::Write::write_all(&mut z, d).unwrap();
        }
        z.finish().unwrap();
    };
    let manifest = br#"{"format": "kernelstudio-workspace", "version": 1, "files": []}"#;
    write_zip(
        "trav.zip",
        &[
            ("kernelstudio-manifest.json", manifest),
            ("files/../../escape.txt", b"x"),
        ],
    );
    write_zip(
        "abs.zip",
        &[
            ("kernelstudio-manifest.json", manifest),
            ("/tmp/abs.txt", b"x"),
        ],
    );
    write_zip("nomanifest.zip", &[("files/a.txt", b"x")]);
    write_zip(
        "badsha.zip",
        &[
            ("kernelstudio-manifest.json", br#"{"format": "kernelstudio-workspace", "version": 1, "files": [{"path": "a.txt", "sha256": "00"}]}"#),
            ("files/a.txt", b"x"),
        ],
    );
    std::fs::write(t.path().join("work/notzip.zip"), b"PK\x03\x04garbage").unwrap();
    for name in ["trav.zip", "abs.zip", "nomanifest.zip", "notzip.zip"] {
        let code = c.err_code("workspace.restore", json!({"archive": {"root": "work", "path": name}, "dest": {"root": "work", "path": "r"}}));
        assert_eq!(code, "bad_request", "{name}");
    }
    let r = c.ok("workspace.restore", json!({"archive": {"root": "work", "path": "badsha.zip"}, "dest": {"root": "work", "path": "r"}}));
    assert_eq!(r["written"], 0);
    assert!(
        r["errors"][0]["error"]
            .as_str()
            .unwrap()
            .contains("checksum")
    );
    assert!(!t.path().join("work/r/a.txt").exists());
    assert!(!t.path().join("escape.txt").exists());
    assert_eq!(
        c.err_code("workspace.restore", json!({"archive": {"root": "work", "path": "badsha.zip"}, "dest": {"root": "input", "path": ""}})),
        "read_only"
    );
}

#[test]
fn templates_create_projects_without_overwriting() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let l = c.ok("templates.list", json!({}));
    assert!(l["templates"].as_array().unwrap().len() >= 5);
    let r = c.ok(
        "templates.create",
        json!({"template": "python-ml", "dest": {"root": "work"}, "name": "demo"}),
    );
    assert_eq!(r["open"], "demo/train.py");
    assert!(t.path().join("work/demo/requirements.txt").exists());
    assert_eq!(
        c.err_code(
            "templates.create",
            json!({"template": "python-ml", "dest": {"root": "work"}, "name": "demo"})
        ),
        "already_exists"
    );
    assert_eq!(
        c.err_code(
            "templates.create",
            json!({"template": "python-ml", "dest": {"root": "work"}, "name": "../x"})
        ),
        "bad_request"
    );
    assert_eq!(
        c.err_code(
            "templates.create",
            json!({"template": "python-ml", "dest": {"root": "input"}, "name": "x"})
        ),
        "read_only"
    );
}

#[test]
fn resources_snapshot_and_bounded_subscription() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let s = c.ok("res.snapshot", json!({}));
    let sample = &s["sample"];
    assert!(sample["cpu"]["allocation"].as_f64().unwrap() > 0.0);
    assert!(sample["memory"]["limit"].as_u64().unwrap() > 0);
    assert!(sample["gpu"]["available"].is_boolean());
    assert_eq!(sample["disk"].as_array().unwrap().len(), 2);
    c.ok("res.subscribe", json!({"interval_ms": 1000}));
    let ev = c.wait_for(
        |p| matches!(&p.msg, Message::Evt { e, .. } if e == "res.sample"),
        Duration::from_secs(5),
    );
    assert!(ev.is_some());
    c.ok("res.unsubscribe", json!({}));
    std::thread::sleep(Duration::from_millis(2500));
    // Drain anything in flight, then expect silence.
    while c
        .wait_for(
            |p| matches!(&p.msg, Message::Evt { e, .. } if e == "res.sample"),
            Duration::from_millis(200),
        )
        .is_some()
    {}
    let ev = c.wait_for(
        |p| matches!(&p.msg, Message::Evt { e, .. } if e == "res.sample"),
        Duration::from_millis(2500),
    );
    assert!(ev.is_none(), "sampling stops when unsubscribed");
    assert_eq!(
        c.err_code("res.subscribe", json!({"interval_ms": "fast"})),
        "bad_request"
    );
}

#[test]
fn terminals_activate_the_kernel_virtualenv() {
    // A kernel running from a venv: its bin dir leads PATH in terminals,
    // VIRTUAL_ENV and KERNELSTUDIO_PYTHON are set. (Shell rc files may still
    // rewrite PATH; this checks what the runtime itself provides.)
    let dir = workspace();
    let venv = dir.path().join("venv");
    std::fs::create_dir_all(venv.join("bin")).unwrap();
    std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    let mut cfg = config(dir.path());
    cfg["python"] = json!(venv.join("bin/python"));
    let mut c = Client::start_with(cfg);
    let id = c.ok(
        "term.create",
        json!({"kind": "snippet", "lang": "sh", "code": "echo \"P=${PATH%%:*}|V=$VIRTUAL_ENV|K=$KERNELSTUDIO_PYTHON|\""}),
    )["id"]
        .as_u64()
        .unwrap();
    let bin = venv.join("bin");
    let want = format!(
        "P={}|V={}|K={}|",
        bin.display(),
        venv.display(),
        bin.join("python").display()
    );
    c.term_until(id, &want, Duration::from_secs(10));

    // A system interpreter is not an environment: PATH order is untouched.
    let dir2 = workspace();
    let mut cfg2 = config(dir2.path());
    cfg2["python"] = json!("/usr/bin/python3");
    let mut c2 = Client::start_with(cfg2);
    let id2 = c2.ok(
        "term.create",
        json!({"kind": "snippet", "lang": "sh", "code": "echo \"V=${VIRTUAL_ENV:-none}|K=$KERNELSTUDIO_PYTHON|\""}),
    )["id"]
        .as_u64()
        .unwrap();
    c2.term_until(id2, "V=none|K=/usr/bin/python3|", Duration::from_secs(10));
}
