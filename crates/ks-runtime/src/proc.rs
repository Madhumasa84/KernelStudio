//! Process supervisor.
//!
//! Everything KernelStudio launches (terminal shells, agents, "run file",
//! download jobs) is started as the leader of a new session and registered
//! here. Signals are only ever sent to sessions we created, addressed by our
//! own managed id: clients can never name an arbitrary pid.
//!
//! The runtime is also a child subreaper (`PR_SET_CHILD_SUBREAPER`), so
//! descendants that escape their session (daemons, double forks) are
//! re-parented to us rather than to init; the shutdown sweep finds and stops
//! them, and [`Supervisor::reap_orphans`] collects their zombies.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use ks_protocol::codes;
use rustix::process::{Pid, Signal, WaitOptions};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::error::{RpcError, RpcResult};
use crate::server::{Ctx, Reply, params, unknown};

const KEEP_EXITED: usize = 100;

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Set process-level attributes at startup.
pub fn init_process_attributes() {
    // Die with the kernel even if it is SIGKILLed (stdin EOF also triggers
    // shutdown; this covers the case where a forked child holds the pipe).
    let _ = rustix::process::set_parent_process_death_signal(Some(Signal::TERM));
    if let Ok(expected) = std::env::var("KS_PARENT_PID") {
        let actual = rustix::process::getppid().map(|p| p.as_raw_nonzero().get().to_string());
        if actual.as_deref() != Some(expected.as_str()) {
            eprintln!("[kernelstudio-runtime] parent exited before startup; exiting");
            std::process::exit(1);
        }
    }
    let _ = rustix::process::set_child_subreaper(Some(rustix::process::getpid()));
}

#[derive(Clone, Debug)]
pub struct Managed {
    pub id: u32,
    pub pid: i32,
    pub kind: String,
    pub label: String,
    pub command: Vec<String>,
    pub cwd: String,
    pub started_ms: i64,
    pub started: Instant,
    pub exit: Option<(Option<i32>, Option<String>, i64)>,
    pub owner: Value,
}

#[derive(Default)]
struct Inner {
    procs: BTreeMap<u32, Managed>,
    next: u32,
    last_cpu: HashMap<u32, (u64, Instant)>,
}

#[derive(Clone, Default)]
pub struct Supervisor {
    inner: Arc<Mutex<Inner>>,
}

/// One line of `/proc/<pid>/stat`.
#[derive(Debug, Clone)]
pub struct ProcStat {
    pub pid: i32,
    pub comm: String,
    pub state: char,
    pub ppid: i32,
    pub pgrp: i32,
    pub session: i32,
    pub ticks: u64,
    pub rss_pages: u64,
}

pub fn parse_stat(s: &str) -> Option<ProcStat> {
    // comm may contain spaces and parentheses; it ends at the last ')'.
    let open = s.find('(')?;
    let close = s.rfind(')')?;
    let pid = s[..open].trim().parse().ok()?;
    let comm = s.get(open + 1..close)?.to_string();
    let f: Vec<&str> = s.get(close + 1..)?.split_whitespace().collect();
    let num = |i: usize| -> Option<u64> { f.get(i)?.parse().ok() };
    Some(ProcStat {
        pid,
        comm,
        state: f.first()?.chars().next()?,
        ppid: f.get(1)?.parse().ok()?,
        pgrp: f.get(2)?.parse().ok()?,
        session: f.get(3)?.parse().ok()?,
        ticks: num(11)? + num(12)?,
        rss_pages: num(21)?,
    })
}

pub fn scan_proc() -> Vec<ProcStat> {
    let Ok(rd) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    rd.filter_map(|e| {
        let e = e.ok()?;
        let name = e.file_name();
        let name = name.to_str()?;
        if !name.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        parse_stat(&std::fs::read_to_string(format!("/proc/{name}/stat")).ok()?)
    })
    .collect()
}

#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Interrupt,
    Terminate,
    Kill,
}

fn send(pgrp: i32, sig: Signal) {
    if let Some(p) = Pid::from_raw(pgrp) {
        let _ = rustix::process::kill_process_group(p, sig);
    }
}

impl Supervisor {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register(
        &self,
        pid: i32,
        kind: &str,
        label: &str,
        command: Vec<String>,
        cwd: &str,
        owner: Value,
    ) -> u32 {
        let mut g = self.inner.lock().unwrap();
        g.next += 1;
        let id = g.next;
        g.procs.insert(
            id,
            Managed {
                id,
                pid,
                kind: kind.into(),
                label: label.into(),
                command,
                cwd: cwd.into(),
                started_ms: now_ms(),
                started: Instant::now(),
                exit: None,
                owner,
            },
        );
        id
    }

    pub fn mark_exited(&self, id: u32, code: Option<i32>, signal: Option<String>) {
        let mut g = self.inner.lock().unwrap();
        if let Some(p) = g.procs.get_mut(&id) {
            p.exit = Some((code, signal, now_ms()));
        }
        g.last_cpu.remove(&id);
        let exited: Vec<u32> = g
            .procs
            .values()
            .filter(|p| p.exit.is_some())
            .map(|p| p.id)
            .collect();
        if exited.len() > KEEP_EXITED {
            for id in &exited[..exited.len() - KEEP_EXITED] {
                g.procs.remove(id);
            }
        }
    }

    pub fn get(&self, id: u32) -> Option<Managed> {
        self.inner.lock().unwrap().procs.get(&id).cloned()
    }

    /// Managed processes with CPU and memory aggregated over each session.
    pub fn snapshot(&self, procs: &[ProcStat]) -> Vec<Value> {
        let tick = rustix::param::clock_ticks_per_second() as f64;
        let page = rustix::param::page_size() as u64;
        let mut by_session: HashMap<i32, (u64, u64, usize)> = HashMap::new();
        let names: HashMap<i32, &str> = procs.iter().map(|p| (p.pid, p.comm.as_str())).collect();
        for p in procs {
            if p.state == 'Z' {
                continue;
            }
            let e = by_session.entry(p.session).or_default();
            e.0 += p.ticks;
            e.1 += p.rss_pages * page;
            e.2 += 1;
        }
        let mut g = self.inner.lock().unwrap();
        let now = Instant::now();
        let mut out = Vec::new();
        let ids: Vec<u32> = g.procs.keys().copied().collect();
        for id in ids {
            let p = g.procs[&id].clone();
            let running = p.exit.is_none();
            let (ticks, rss, n) = if running {
                by_session.get(&p.pid).copied().unwrap_or_default()
            } else {
                (0, 0, 0)
            };
            let cpu = match g.last_cpu.insert(id, (ticks, now)) {
                Some((t0, i0)) if running && ticks >= t0 => {
                    let dt = now.duration_since(i0).as_secs_f64();
                    if dt > 0.05 {
                        (ticks - t0) as f64 / tick / dt * 100.0
                    } else {
                        0.0
                    }
                }
                _ => 0.0,
            };
            let (code, signal, ended) = p.exit.clone().unwrap_or((None, None, 0));
            out.push(json!({
                "id": p.id, "pid": p.pid, "kind": p.kind, "label": p.label, "command": p.command,
                "name": if running { names.get(&p.pid).copied() } else { None },
                "cwd": p.cwd, "started_ms": p.started_ms,
                "runtime_s": if running { p.started.elapsed().as_secs_f64() } else { ((ended - p.started_ms) as f64 / 1000.0).max(0.0) },
                "state": if running { "running" } else { "exited" },
                "exit_code": code, "signal": signal, "owner": p.owner,
                "cpu_percent": (cpu * 10.0).round() / 10.0, "rss_bytes": rss, "processes": n,
            }));
        }
        out
    }

    /// Process groups in the session led by `pid`.
    fn groups(pid: i32, procs: &[ProcStat]) -> Vec<i32> {
        let mut g: Vec<i32> = procs
            .iter()
            .filter(|p| p.session == pid)
            .map(|p| p.pgrp)
            .collect();
        g.push(pid);
        g.sort_unstable();
        g.dedup();
        g
    }

    pub fn signal(&self, id: u32, action: Action) -> RpcResult<()> {
        let p = self
            .get(id)
            .ok_or_else(|| RpcError::not_found(format!("no managed process {id}")))?;
        if p.exit.is_some() {
            return Err(RpcError::new(
                codes::NOT_FOUND,
                format!("process {id} has already exited"),
            ));
        }
        let groups = Self::groups(p.pid, &scan_proc());
        for g in groups {
            match action {
                Action::Interrupt => send(g, Signal::INT),
                Action::Terminate => {
                    // Interactive shells ignore SIGTERM but exit on SIGHUP.
                    send(g, Signal::HUP);
                    send(g, Signal::TERM);
                    send(g, Signal::CONT);
                }
                Action::Kill => send(g, Signal::KILL),
            }
        }
        Ok(())
    }

    /// Terminate every running managed session, escalate to SIGKILL after
    /// `grace`, then stop any re-parented orphans.
    pub fn shutdown_all(&self, grace: Duration) {
        let running: Vec<u32> = self
            .inner
            .lock()
            .unwrap()
            .procs
            .values()
            .filter(|p| p.exit.is_none())
            .map(|p| p.id)
            .collect();
        let pids: Vec<i32> = running
            .iter()
            .filter_map(|id| self.get(*id))
            .map(|p| p.pid)
            .collect();
        for id in &running {
            let _ = self.signal(*id, Action::Terminate);
        }
        let deadline = Instant::now() + grace;
        while Instant::now() < deadline {
            let procs = scan_proc();
            if !procs
                .iter()
                .any(|p| p.state != 'Z' && pids.contains(&p.session))
            {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let procs = scan_proc();
        for pid in &pids {
            for g in Self::groups(*pid, &procs) {
                send(g, Signal::KILL);
            }
        }
        // Escaped descendants were re-parented to us (subreaper).
        let me = std::process::id() as i32;
        for _ in 0..2 {
            for p in scan_proc()
                .iter()
                .filter(|p| p.ppid == me && p.state != 'Z')
            {
                if let Some(pid) = Pid::from_raw(p.pid) {
                    let _ = rustix::process::kill_process(pid, Signal::KILL);
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        while let Ok(Some(_)) = rustix::process::waitpid(None, WaitOptions::NOHANG) {}
    }

    /// Collect zombies of re-parented orphans. Never touches children that
    /// another owner (PTY waiter, tokio) is waiting for: those are in the
    /// owned set, which stays locked while we scan and reap.
    pub fn reap_orphans(&self) {
        let owned = crate::util::owned_pids();
        for pid in orphan_zombies(std::process::id() as i32, &scan_proc(), &owned) {
            if let Some(pid) = Pid::from_raw(pid) {
                let _ = rustix::process::waitpid(Some(pid), WaitOptions::NOHANG);
            }
        }
    }
}

/// Zombie children of `me` that nobody else will wait for.
fn orphan_zombies(me: i32, procs: &[ProcStat], owned: &BTreeSet<i32>) -> Vec<i32> {
    procs
        .iter()
        .filter(|p| p.ppid == me && p.state == 'Z' && !owned.contains(&p.pid))
        .map(|p| p.pid)
        .collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SignalParams {
    id: u32,
    action: Action,
    #[serde(default)]
    confirm: bool,
}

pub async fn rpc(ctx: &Arc<Ctx>, m: &str, p: Value) -> RpcResult<Reply> {
    match m {
        "proc.list" => {
            let ctx = ctx.clone();
            let list = tokio::task::spawn_blocking(move || ctx.procs.snapshot(&scan_proc()))
                .await
                .unwrap_or_default();
            Ok(json!({ "processes": list }).into())
        }
        "proc.signal" => {
            let p: SignalParams = params(p)?;
            if p.action == Action::Kill && !p.confirm {
                return Err(RpcError::confirm("force-killing a process"));
            }
            ctx.procs.signal(p.id, p.action)?;
            Ok(json!({"id": p.id, "signalled": true}).into())
        }
        _ => Err(unknown(m)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reaps_only_unowned_zombie_children() {
        let p = |pid, ppid, state| ProcStat {
            pid,
            comm: "x".into(),
            state,
            ppid,
            pgrp: pid,
            session: pid,
            ticks: 0,
            rss_pages: 0,
        };
        let procs = [
            p(10, 1, 'Z'),  // orphan zombie re-parented to us: reap
            p(11, 1, 'Z'),  // our git child, exited, tokio will wait: keep
            p(12, 1, 'S'),  // running child: keep
            p(13, 99, 'Z'), // someone else's zombie: keep
        ];
        let owned = BTreeSet::from([11]);
        assert_eq!(orphan_zombies(1, &procs, &owned), vec![10]);
    }

    #[test]
    fn owned_children_keep_their_exit_status_through_orphan_reaping() {
        // Regression: the reaper stole zombies of git processes tokio was
        // about to wait for (ECHILD; the UI said "not a Git repository").
        // Every spawn in this crate is owned, so reaping here is safe.
        let (mut child, owned) = crate::util::spawn_owned(
            || {
                std::process::Command::new("sh")
                    .args(["-c", "exit 7"])
                    .spawn()
            },
            |c| Some(c.id()),
        )
        .unwrap();
        let pid = child.id() as i32;
        let deadline = Instant::now() + Duration::from_secs(5);
        while !scan_proc().iter().any(|p| p.pid == pid && p.state == 'Z') {
            assert!(Instant::now() < deadline, "child never became a zombie");
            std::thread::sleep(Duration::from_millis(5));
        }
        Supervisor::new().reap_orphans();
        let status = child
            .wait()
            .expect("the owner can still wait for its child");
        assert_eq!(status.code(), Some(7));
        drop(owned);
    }

    #[test]
    fn parses_stat_with_tricky_comm() {
        let s = "1234 (my (weird) proc) S 1 1234 1234 0 -1 4194560 100 0 0 0 7 3 0 0 20 0 1 0 55 1000 250 18446744073709551615";
        let p = parse_stat(s).unwrap();
        assert_eq!(p.pid, 1234);
        assert_eq!(p.comm, "my (weird) proc");
        assert_eq!(p.state, 'S');
        assert_eq!((p.ppid, p.pgrp, p.session), (1, 1234, 1234));
        assert_eq!(p.ticks, 10);
        assert_eq!(p.rss_pages, 250);
        assert!(parse_stat("garbage").is_none());
    }

    #[test]
    fn scan_finds_self() {
        let me = std::process::id() as i32;
        assert!(scan_proc().iter().any(|p| p.pid == me));
    }
}
