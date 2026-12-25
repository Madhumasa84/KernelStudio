//! End-to-end tests against the real runtime binary over its stdio pipes.

mod common;

use std::time::Duration;

use common::*;
use ks_protocol::{MAX_FRAME_LEN, Message, PROTOCOL_VERSION};
use serde_json::json;

#[test]
fn handshake_reports_roots_and_rejects_wrong_protocol() {
    let t = workspace();
    let c = Client::start(t.path());
    assert_eq!(c.welcome["roots"].as_array().unwrap().len(), 2);

    let (mut child, mut stdin, rx) = spawn_raw();
    let hello = Message::Hello {
        protocol: PROTOCOL_VERSION + 1,
        client: "x".into(),
        config: config(t.path()),
    };
    std::io::Write::write_all(
        &mut stdin,
        &ks_protocol::Packet::new(hello).encode().unwrap(),
    )
    .unwrap();
    let p = rx.recv_timeout(Duration::from_secs(5)).unwrap();
    assert!(matches!(p.msg, Message::Evt { ref e, .. } if e == "protocol.error"));
    assert_eq!(child.wait().unwrap().code(), Some(2));
}

#[test]
fn malformed_and_unknown_requests_get_errors_not_crashes() {
    let t = workspace();
    let mut c = Client::start(t.path());
    assert_eq!(c.err_code("nope.method", json!({})), "unknown_method");
    assert_eq!(
        c.err_code("fs.list", json!({"root": "work", "bogus": 1})),
        "bad_request"
    );
    assert_eq!(
        c.err_code("fs.list", json!({"root": "missing"})),
        "not_found"
    );
    // Misspelled or extra parameters are refused in every namespace.
    for (m, p) in [
        ("git.status", json!({"root": "work", "bogus": 1})),
        (
            "term.resize",
            json!({"id": 1, "cols": 80, "rows": 24, "bogus": 1}),
        ),
        ("term.close", json!({"id": 1, "confrim": true})),
        ("exp.runs", json!({"experimnt": "x"})),
        ("agents.list", json!({"refresh": false, "bogus": 1})),
    ] {
        assert_eq!(c.err_code(m, p), "bad_request", "{m}");
    }

    // Invalid JSON inside a well-formed frame: stream survives.
    let body = b"{not json";
    let mut frame = ((body.len() + 4) as u32).to_be_bytes().to_vec();
    frame.extend((body.len() as u32).to_be_bytes());
    frame.extend(body);
    c.write_raw(&frame);
    // A request with a bad method name but parseable id gets a response.
    let body = br#"{"t":"req","id":"bad1","m":"FS.LIST"}"#;
    let mut frame = ((body.len() + 4) as u32).to_be_bytes().to_vec();
    frame.extend((body.len() as u32).to_be_bytes());
    frame.extend(body);
    c.write_raw(&frame);
    let r = c.wait_for(
        |p| matches!(&p.msg, Message::Res { id, .. } if id == "bad1"),
        Duration::from_secs(5),
    );
    assert!(r.is_some());
    // Still alive and serving.
    c.ok("session.ping", json!({}));
}

#[test]
fn oversized_frame_is_fatal_and_runtime_exits() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let mut frame = ((MAX_FRAME_LEN + 1) as u32).to_be_bytes().to_vec();
    frame.extend([0u8; 16]);
    c.write_raw(&frame);
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(3));
}

#[test]
fn filesystem_roundtrip_and_confinement() {
    let t = workspace();
    let mut c = Client::start(t.path());
    c.ok(
        "fs.create",
        json!({"root": "work", "path": "src", "dir": true}),
    );
    let w = c.ok(
        "fs.write",
        json!({"root": "work", "path": "src/main.py", "content": "print('hi')\n"}),
    );
    let rev = w["revision"].as_str().unwrap().to_string();
    let (r, att) = c.request_with(
        "fs.read",
        json!({"root": "work", "path": "src/main.py"}),
        vec![],
    );
    let r = r.unwrap();
    assert_eq!(att, b"print('hi')\n");
    assert_eq!(r["revision"], rev);
    assert_eq!(r["binary"], false);

    // Saving with a stale revision after an external edit is a conflict.
    std::fs::write(t.path().join("work/src/main.py"), "edited by agent\n").unwrap();
    let code = c.err_code(
        "fs.write",
        json!({"root": "work", "path": "src/main.py", "content": "x", "expected_revision": rev}),
    );
    assert_eq!(code, "conflict");

    let l = c.ok("fs.list", json!({"root": "work", "path": ""}));
    assert_eq!(l["entries"][0]["name"], "src");

    // Read-only dataset root.
    let l = c.ok("fs.list", json!({"root": "input", "path": "dataset"}));
    assert_eq!(l["entries"][0]["name"], "train.csv");
    assert_eq!(
        c.err_code(
            "fs.write",
            json!({"root": "input", "path": "dataset/x", "content": "y"})
        ),
        "read_only"
    );
    assert_eq!(
        c.err_code(
            "fs.delete",
            json!({"root": "input", "path": "dataset/train.csv", "confirm": true})
        ),
        "read_only"
    );

    // Traversal and absolute paths.
    for p in ["../input/dataset/train.csv", "/etc/passwd", "src/../../x"] {
        assert_eq!(
            c.err_code("fs.read", json!({"root": "work", "path": p})),
            "outside_workspace",
            "{p}"
        );
    }
    std::os::unix::fs::symlink("/etc", t.path().join("work/etc")).unwrap();
    assert_eq!(
        c.err_code("fs.read", json!({"root": "work", "path": "etc/hostname"})),
        "outside_workspace"
    );
    // A link to a folder opens like that folder when it stays in the root,
    // and not at all when it leaves it.
    std::os::unix::fs::symlink("src", t.path().join("work/alias")).unwrap();
    let names = |v: &serde_json::Value| -> Vec<String> {
        let entries = v["entries"].as_array().unwrap();
        entries
            .iter()
            .map(|e| e["name"].as_str().unwrap().to_string())
            .collect()
    };
    let direct = c.ok("fs.list", json!({"root": "work", "path": "src"}));
    let linked = c.ok("fs.list", json!({"root": "work", "path": "alias"}));
    assert!(!names(&direct).is_empty());
    assert_eq!(names(&linked), names(&direct));
    let watched = c.ok("fs.watch", json!({"root": "work", "path": "alias"}));
    assert_eq!(watched["path"], "src");
    for m in ["fs.list", "fs.watch"] {
        assert_eq!(
            c.err_code(m, json!({"root": "work", "path": "etc"})),
            "outside_workspace",
            "{m}"
        );
    }

    // Delete requires confirmation.
    assert_eq!(
        c.err_code("fs.delete", json!({"root": "work", "path": "src"})),
        "confirmation_required"
    );
    c.ok(
        "fs.delete",
        json!({"root": "work", "path": "src", "confirm": true}),
    );
    assert!(!t.path().join("work/src").exists());
}

#[test]
fn chunked_upload_and_download() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let data: Vec<u8> = (0..3_000_000u32).map(|i| (i % 251) as u8).collect();
    let b = c.ok(
        "fs.upload_begin",
        json!({"root": "work", "path": "blob.bin", "size": data.len()}),
    );
    let id = b["upload_id"].as_u64().unwrap();
    for (i, chunk) in data.chunks(1 << 20).enumerate() {
        let (r, _) = c.request_with(
            "fs.upload_chunk",
            json!({"upload_id": id, "offset": i << 20}),
            chunk.to_vec(),
        );
        r.unwrap();
    }
    c.ok("fs.upload_finish", json!({"upload_id": id}));
    assert_eq!(std::fs::read(t.path().join("work/blob.bin")).unwrap(), data);

    let mut got = Vec::new();
    loop {
        let (r, att) = c.request_with(
            "fs.read_chunk",
            json!({"root": "work", "path": "blob.bin", "offset": got.len(), "length": 1 << 20}),
            vec![],
        );
        let r = r.unwrap();
        got.extend(att);
        if r["eof"] == true {
            break;
        }
    }
    assert_eq!(got, data);

    // Out-of-order chunks are refused; oversize is refused.
    let b = c.ok(
        "fs.upload_begin",
        json!({"root": "work", "path": "b2", "size": 4}),
    );
    let id = b["upload_id"].as_u64().unwrap();
    assert!(
        c.request_with(
            "fs.upload_chunk",
            json!({"upload_id": id, "offset": 2}),
            vec![1]
        )
        .0
        .is_err()
    );
    assert!(
        c.request_with(
            "fs.upload_chunk",
            json!({"upload_id": id, "offset": 0}),
            vec![1; 5]
        )
        .0
        .is_err()
    );
    c.ok("fs.upload_cancel", json!({"upload_id": id}));
    let leftovers: Vec<_> = std::fs::read_dir(t.path().join("work"))
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().contains(".ks-"))
        .collect();
    assert!(leftovers.is_empty());
}

#[test]
fn watched_folder_reports_changes_but_not_reads() {
    let t = workspace();
    let mut c = Client::start(t.path());
    c.ok(
        "fs.write",
        json!({"root": "work", "path": "a.txt", "content": "one\n"}),
    );
    c.ok("fs.watch", json!({"root": "work", "path": ""}));
    let changed =
        |p: &ks_protocol::Packet| matches!(&p.msg, Message::Evt { e, .. } if e == "fs.changed");

    // Looking is not changing. The explorer lists a folder again whenever it
    // is reported changed, so a listing that counted as a change would repeat
    // without end.
    c.ok("fs.list", json!({"root": "work", "path": ""}));
    let (read, _) = c.request_with("fs.read", json!({"root": "work", "path": "a.txt"}), vec![]);
    read.unwrap();
    std::fs::read(t.path().join("work/a.txt")).unwrap();
    assert!(
        c.wait_for(changed, Duration::from_millis(600)).is_none(),
        "reading a watched folder was reported as a change"
    );

    // A write by another program is reported, as the file and its folder.
    std::fs::write(t.path().join("work/b.txt"), "two\n").unwrap();
    let p = c
        .wait_for(changed, Duration::from_secs(5))
        .expect("no fs.changed after a write");
    let Message::Evt { p, .. } = &p.msg else {
        unreachable!()
    };
    let paths: Vec<&str> = p["changes"]
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["path"].as_str().unwrap())
        .collect();
    assert!(paths.contains(&"b.txt") && paths.contains(&""), "{paths:?}");
}

#[test]
fn terminal_echo_resize_and_ctrl_c() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let term = c.ok("term.create", json!({"cols": 80, "rows": 24}));
    let id = term["id"].as_u64().unwrap();
    c.note(
        "term.input",
        json!({"id": id, "data": "echo ks-$((40+2))\n"}),
        vec![],
    );
    c.term_until(id, "ks-42", Duration::from_secs(10));

    c.ok("term.resize", json!({"id": id, "cols": 132, "rows": 40}));
    c.note(
        "term.input",
        json!({"id": id, "data": "stty size\n"}),
        vec![],
    );
    c.term_until(id, "40 132", Duration::from_secs(10));

    // Ctrl+C interrupts a foreground job; the shell survives.
    c.note(
        "term.input",
        json!({"id": id, "data": "sleep 100\n"}),
        vec![],
    );
    std::thread::sleep(Duration::from_millis(300));
    c.note("term.input", json!({"id": id}), vec![3]);
    c.note(
        "term.input",
        json!({"id": id, "data": "echo after-$((1+1))\n"}),
        vec![],
    );
    c.term_until(id, "after-2", Duration::from_secs(10));

    // Reattach replays scrollback.
    let (r, att) = c.request_with("term.attach", json!({"id": id}), vec![]);
    assert!(r.is_ok());
    assert!(String::from_utf8_lossy(&att).contains("ks-42"));

    // Ctrl+D ends the shell.
    c.note("term.input", json!({"id": id}), vec![4]);
    let exit = c.wait_for(
        |p| matches!(&p.msg, Message::Evt { e, p } if e == "term.exit" && p["id"] == id),
        Duration::from_secs(10),
    );
    assert!(exit.is_some());
}

#[test]
fn output_flood_is_bounded_and_other_terminals_stay_responsive() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let noisy = c.ok("term.create", json!({}))["id"].as_u64().unwrap();
    let quiet = c.ok("term.create", json!({}))["id"].as_u64().unwrap();
    // Flood without acknowledging anything. A shell can need seconds to
    // start on a busy machine, so wait for the output itself: until the
    // window is all but used, and then a while longer.
    c.note(
        "term.input",
        json!({"id": noisy, "data": "yes ks-flood-line\n"}),
        vec![],
    );
    let from_noisy = |p: &ks_protocol::Packet| matches!(&p.msg, Message::Evt { e, p } if e == "term.data" && p["id"] == noisy);
    let mut noisy_bytes = 0usize;
    while noisy_bytes < 1024 * 1024 - 128 * 1024 {
        let p = c.wait_for(from_noisy, Duration::from_secs(30));
        noisy_bytes += p
            .expect("the flood never filled the window")
            .attachment
            .len();
    }
    std::thread::sleep(Duration::from_millis(1000));
    // The quiet terminal still answers promptly.
    let start = std::time::Instant::now();
    c.note(
        "term.input",
        json!({"id": quiet, "data": "echo quiet-$((2+3))\n"}),
        vec![],
    );
    c.term_until(quiet, "quiet-5", Duration::from_secs(10));
    assert!(start.elapsed() < Duration::from_secs(5));

    // The noisy terminal sent at most one window of unacked output.
    while let Some(p) = c.wait_for(from_noisy, Duration::from_millis(300)) {
        noisy_bytes += p.attachment.len();
    }
    assert!(
        noisy_bytes as u64 <= 1024 * 1024 + 65536,
        "sent {noisy_bytes} unacked bytes"
    );

    // Acknowledging catches up via a single bounded resync.
    c.note(
        "term.ack",
        json!({"id": noisy, "bytes": noisy_bytes}),
        vec![],
    );
    let r = c.wait_for(
        |p| matches!(&p.msg, Message::Evt { e, p } if e == "term.resync" && p["id"] == noisy),
        Duration::from_secs(5),
    );
    let r = r.expect("resync after ack");
    assert!(r.attachment.len() <= 256 * 1024, "resync is a bounded tail");
    c.note("term.input", json!({"id": noisy}), vec![3]);
}

#[test]
fn processes_are_cleaned_up_when_the_pipe_closes() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let id = c.ok("term.create", json!({}))["id"].as_u64().unwrap();
    // A background job plus a process that escapes its session.
    let pidfile = t.path().join("work/pids");
    let cmd = format!(
        "sleep 300 & echo $! > {p}; setsid sh -c 'echo $$ >> {p}; exec sleep 301' & sleep 0.5; echo started-$((3+4))\n",
        p = pidfile.display()
    );
    c.note("term.input", json!({"id": id, "data": cmd}), vec![]);
    c.term_until(id, "started-7", Duration::from_secs(10));
    std::thread::sleep(Duration::from_millis(300));
    let pids: Vec<i32> = std::fs::read_to_string(&pidfile)
        .unwrap()
        .split_whitespace()
        .map(|s| s.parse().unwrap())
        .collect();
    assert_eq!(pids.len(), 2);
    assert!(pids.iter().all(|p| pid_alive(*p)));

    c.close_stdin();
    assert_eq!(c.wait_exit(Duration::from_secs(10)), Some(0));
    std::thread::sleep(Duration::from_millis(300));
    for p in pids {
        assert!(!pid_alive(p), "pid {p} survived runtime shutdown");
    }
}

#[test]
fn process_signals_only_for_managed_ids_and_kill_needs_confirm() {
    let t = workspace();
    let mut c = Client::start(t.path());
    let term = c.ok("term.create", json!({}));
    let proc_id = term["proc_id"].as_u64().unwrap();
    let list = c.ok("proc.list", json!({}));
    assert!(
        list["processes"]
            .as_array()
            .unwrap()
            .iter()
            .any(|p| p["id"] == proc_id)
    );
    assert_eq!(
        c.err_code("proc.signal", json!({"id": 9999, "action": "terminate"})),
        "not_found"
    );
    assert_eq!(
        c.err_code("proc.signal", json!({"id": proc_id, "action": "kill"})),
        "confirmation_required"
    );
    c.ok(
        "proc.signal",
        json!({"id": proc_id, "action": "kill", "confirm": true}),
    );
    let exit = c.wait_for(
        |p| matches!(&p.msg, Message::Evt { e, .. } if e == "term.exit"),
        Duration::from_secs(10),
    );
    assert!(exit.is_some());
}

#[test]
fn disabled_features_are_refused_with_reason() {
    let t = workspace();
    let mut cfg = config(t.path());
    cfg["features"] =
        json!({"terminal": {"enabled": false, "reason": "Not permitted on this runtime"}});
    let mut c = Client::start_with(cfg);
    let e = c.request("term.create", json!({})).unwrap_err();
    assert_eq!(e["code"], "feature_disabled");
    assert_eq!(e["message"], "Not permitted on this runtime");
}

#[test]
fn acking_client_gets_a_flood_through_without_resend_loops() {
    // A client that acks with latency (like a browser over a notebook comm)
    // lags during a flood. Catch-up must not degenerate into repeated large
    // snapshots, and the program must not be slowed to a crawl.
    let t = workspace();
    let mut c = Client::start(t.path());
    const PAYLOAD: usize = 20_000_000;
    let code =
        format!("head -c {PAYLOAD} /dev/zero | tr '\\0' x | fold -w 200; echo END-$((40+2))");
    let id = c.ok(
        "term.create",
        json!({"kind": "snippet", "lang": "sh", "code": code}),
    )["id"]
        .as_u64()
        .unwrap();
    let start = std::time::Instant::now();
    let (mut received, mut pending, mut resyncs) = (0usize, 0usize, 0usize);
    let mut last = Vec::<u8>::new();
    let mut last_data = start;
    loop {
        assert!(
            start.elapsed() < Duration::from_secs(20),
            "flood did not finish"
        );
        let Some(p) = c.wait_for(
            |p| matches!(&p.msg, Message::Evt { e, p } if (e == "term.data" || e == "term.resync") && p["id"] == id),
            Duration::from_millis(50),
        ) else {
            // Idle: ack everything rendered so far, as the frontend does.
            if pending > 0 {
                c.note("term.ack", json!({"id": id, "bytes": pending}), vec![]);
                pending = 0;
            } else {
                // Nothing is owed, so the runtime is free to send. A short gap
                // is the producer starting up or losing the CPU on a loaded
                // machine; only a lasting one is a stalled stream.
                assert!(
                    last_data.elapsed() < Duration::from_secs(5),
                    "output stopped after {received} bytes with nothing to ack"
                );
            }
            continue;
        };
        last_data = std::time::Instant::now();
        if matches!(&p.msg, Message::Evt { e, .. } if e == "term.resync") {
            resyncs += 1;
            assert!(p.attachment.len() <= 256 * 1024);
        }
        received += p.attachment.len();
        pending += p.attachment.len();
        last.extend_from_slice(&p.attachment);
        if last.len() > 64 {
            last.drain(..last.len() - 64);
        }
        if String::from_utf8_lossy(&last).contains("END-42") {
            break;
        }
        // Ack in 256 KiB steps after a simulated 20 ms render + round trip.
        if pending >= 256 * 1024 {
            std::thread::sleep(Duration::from_millis(20));
            c.note("term.ack", json!({"id": id, "bytes": pending}), vec![]);
            pending = 0;
        }
    }
    let secs = start.elapsed().as_secs_f64();
    eprintln!(
        "flood: {received} bytes received for {PAYLOAD} produced, {resyncs} resyncs, {secs:.2}s"
    );
    assert!(
        received < PAYLOAD * 2,
        "resend loop: {received} bytes for a {PAYLOAD}-byte flood"
    );
    assert!(secs < 10.0, "flood throttled to a crawl: {secs:.1}s");
}
