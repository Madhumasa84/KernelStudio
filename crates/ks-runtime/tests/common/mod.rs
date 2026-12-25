//! A small synchronous client for driving the runtime binary in tests.
#![allow(dead_code)]

use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{Receiver, RecvTimeoutError, channel};
use std::time::{Duration, Instant};

use ks_protocol::{Message, Packet, decode};
use serde_json::{Value, json};

pub struct Client {
    pub child: Child,
    stdin: Option<ChildStdin>,
    rx: Receiver<Packet>,
    pending: Vec<Packet>,
    next: u64,
    pub welcome: Value,
}

pub fn spawn_raw() -> (Child, ChildStdin, Receiver<Packet>) {
    spawn_env(&[])
}

/// Start the runtime with extra environment variables, for example a PATH
/// that holds only what a test put there.
pub fn spawn_env(env: &[(&str, &std::path::Path)]) -> (Child, ChildStdin, Receiver<Packet>) {
    let mut child = Command::new(env!("CARGO_BIN_EXE_kernelstudio-runtime"))
        // Prevent developer signing settings and aliases from affecting disposable repos.
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .envs(env.iter().copied())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // KS_TEST_STDERR=1 shows the runtime's log while debugging a test.
        .stderr(if std::env::var_os("KS_TEST_STDERR").is_some() {
            Stdio::inherit()
        } else {
            Stdio::null()
        })
        .spawn()
        .expect("spawn runtime");
    let stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let (tx, rx) = channel();
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 65536];
        loop {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => return,
                Ok(n) => buf.extend_from_slice(&chunk[..n]),
            }
            while let Ok(Some((p, used))) = decode(&buf) {
                buf.drain(..used);
                if tx.send(p).is_err() {
                    return;
                }
            }
        }
    });
    (child, stdin, rx)
}

pub fn config(dir: &std::path::Path) -> Value {
    json!({
        "roots": [
            {"id": "work", "path": dir.join("work"), "writable": true, "label": "Working"},
            {"id": "input", "path": dir.join("input"), "writable": false, "label": "Input"}
        ],
        "data_dir": dir.join("data"),
        "provider": {"name": "test"},
    })
}

/// A workspace whose kernel "runs" from a virtual environment, so that
/// `venv/bin` is searched first for tools.
pub fn venv(dir: &std::path::Path) -> Value {
    let venv = dir.join("venv");
    std::fs::create_dir_all(venv.join("bin")).unwrap();
    std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    let mut cfg = config(dir);
    cfg["python"] = json!(venv.join("bin/python"));
    cfg
}

impl Client {
    pub fn start(dir: &std::path::Path) -> Client {
        Self::start_with(config(dir))
    }

    pub fn start_with(cfg: Value) -> Client {
        Self::start_env(cfg, &[])
    }

    pub fn start_env(cfg: Value, env: &[(&str, &std::path::Path)]) -> Client {
        let (child, stdin, rx) = spawn_env(env);
        let mut c = Client {
            child,
            stdin: Some(stdin),
            rx,
            pending: Vec::new(),
            next: 0,
            welcome: Value::Null,
        };
        c.send(Message::Hello {
            protocol: ks_protocol::PROTOCOL_VERSION,
            client: "test".into(),
            config: cfg,
        });
        let w = c
            .wait_for(
                |p| matches!(p.msg, Message::Welcome { .. }),
                Duration::from_secs(10),
            )
            .expect("welcome");
        if let Message::Welcome { info, .. } = w.msg {
            c.welcome = info;
        }
        c
    }

    pub fn send(&mut self, msg: Message) {
        self.send_packet(Packet::new(msg));
    }

    pub fn send_packet(&mut self, p: Packet) {
        let bytes = p.encode().unwrap();
        self.write_raw(&bytes);
    }

    pub fn write_raw(&mut self, bytes: &[u8]) {
        let _ = self.stdin.as_mut().unwrap().write_all(bytes);
        let _ = self.stdin.as_mut().unwrap().flush();
    }

    pub fn close_stdin(&mut self) {
        self.stdin.take();
    }

    /// Wait for a packet matching `f`, buffering others.
    pub fn wait_for(&mut self, f: impl Fn(&Packet) -> bool, timeout: Duration) -> Option<Packet> {
        if let Some(i) = self.pending.iter().position(&f) {
            return Some(self.pending.remove(i));
        }
        let deadline = Instant::now() + timeout;
        loop {
            let left = deadline.saturating_duration_since(Instant::now());
            match self.rx.recv_timeout(left) {
                Ok(p) if f(&p) => return Some(p),
                Ok(p) => self.pending.push(p),
                Err(RecvTimeoutError::Timeout | RecvTimeoutError::Disconnected) => return None,
            }
        }
    }

    pub fn request_with(
        &mut self,
        m: &str,
        p: Value,
        att: Vec<u8>,
    ) -> (Result<Value, Value>, Vec<u8>) {
        self.next += 1;
        let id = format!("t{}", self.next);
        self.send_packet(Packet::with_attachment(
            Message::Req {
                id: id.clone(),
                m: m.into(),
                p,
            },
            att,
        ));
        let r = self
            .wait_for(
                |p| matches!(&p.msg, Message::Res { id: i, .. } if *i == id),
                Duration::from_secs(30),
            )
            .unwrap_or_else(|| panic!("no response to {m}"));
        let att = r.attachment;
        match r.msg {
            Message::Res { ok: true, r, .. } => (Ok(r.unwrap_or(Value::Null)), att),
            Message::Res { e, .. } => (Err(serde_json::to_value(e).unwrap()), Vec::new()),
            _ => unreachable!(),
        }
    }

    pub fn request(&mut self, m: &str, p: Value) -> Result<Value, Value> {
        self.request_with(m, p, Vec::new()).0
    }

    pub fn ok(&mut self, m: &str, p: Value) -> Value {
        self.request(m, p)
            .unwrap_or_else(|e| panic!("{m} failed: {e}"))
    }

    pub fn err_code(&mut self, m: &str, p: Value) -> String {
        match self.request(m, p) {
            Ok(v) => panic!("{m} unexpectedly succeeded: {v}"),
            Err(e) => e["code"].as_str().unwrap().to_string(),
        }
    }

    pub fn note(&mut self, m: &str, p: Value, att: Vec<u8>) {
        self.send_packet(Packet::with_attachment(
            Message::Note { m: m.into(), p },
            att,
        ));
    }

    /// Collect terminal output for `id` until `needle` appears.
    pub fn term_until(&mut self, id: u64, needle: &str, timeout: Duration) -> String {
        let deadline = Instant::now() + timeout;
        let mut seen = String::new();
        while Instant::now() < deadline {
            let left = deadline.saturating_duration_since(Instant::now());
            let Some(p) = self.wait_for(
                |p| matches!(&p.msg, Message::Evt { e, p } if (e == "term.data" || e == "term.resync") && p["id"] == id),
                left,
            ) else {
                break;
            };
            let n = p.attachment.len();
            seen.push_str(&String::from_utf8_lossy(&p.attachment));
            self.note("term.ack", json!({"id": id, "bytes": n}), vec![]);
            if seen.contains(needle) {
                return seen;
            }
        }
        panic!("terminal output never contained {needle:?}; got {seen:?}");
    }

    pub fn wait_exit(&mut self, timeout: Duration) -> Option<i32> {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if let Ok(Some(st)) = self.child.try_wait() {
                return st.code();
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        None
    }
}

impl Drop for Client {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub fn workspace() -> tempfile::TempDir {
    let t = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(t.path().join("work")).unwrap();
    std::fs::create_dir_all(t.path().join("input/dataset")).unwrap();
    std::fs::write(t.path().join("input/dataset/train.csv"), "a,b\n1,2\n").unwrap();
    t
}

pub fn pid_alive(pid: i32) -> bool {
    std::path::Path::new(&format!("/proc/{pid}")).exists()
        && !std::fs::read_to_string(format!("/proc/{pid}/stat"))
            .map(|s| s.contains(") Z "))
            .unwrap_or(true)
}
