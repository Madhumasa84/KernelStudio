//! Running external commands safely.
//!
//! Commands are always built from an argument vector (never a shell string),
//! get `/dev/null` as stdin and piped stdout/stderr, have bounded output
//! capture, and a timeout after which they are killed.

use std::collections::BTreeSet;
use std::ffi::OsStr;
use std::process::{ExitStatus, Stdio};
use std::sync::{Mutex, MutexGuard};
use std::time::Duration;

use ks_protocol::codes;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};

use crate::error::{RpcError, RpcResult};

/// Direct children whose owner will wait for them: commands run here, jobs
/// and terminals. The runtime is a child subreaper and reaps orphaned zombies
/// ([`crate::proc::Supervisor::reap_orphans`]); reaping one of these instead
/// makes its owner's wait fail with ECHILD ("No child processes").
static OWNED: Mutex<BTreeSet<i32>> = Mutex::new(BTreeSet::new());

/// An owned child's registration. Drop it only after the owner's wait has
/// returned.
pub struct Owned(i32);

impl Drop for Owned {
    fn drop(&mut self) {
        owned_pids().remove(&self.0);
    }
}

/// The owned set, locked. The orphan reaper holds this lock while it scans
/// and reaps, and [`spawn_owned`] while it spawns and registers, so a child
/// is never visible to the reaper unregistered.
pub fn owned_pids() -> MutexGuard<'static, BTreeSet<i32>> {
    OWNED.lock().unwrap_or_else(|e| e.into_inner())
}

/// Spawn a child and register it as owned in one step.
pub fn spawn_owned<C, E>(
    spawn: impl FnOnce() -> Result<C, E>,
    pid: impl Fn(&C) -> Option<u32>,
) -> Result<(C, Owned), E> {
    let mut set = owned_pids();
    let child = spawn()?;
    let p = pid(&child).map_or(-1, |p| p as i32);
    set.insert(p);
    Ok((child, Owned(p)))
}

pub fn command(program: impl AsRef<OsStr>) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(program);
    c.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    c.env_remove("KS_PARENT_PID");
    c
}

/// Make the child the leader of a new session, so the supervisor can signal
/// it and all of its descendants as a unit.
pub fn new_session(cmd: &mut tokio::process::Command) {
    // SAFETY: setsid is async-signal-safe and touches no Rust state.
    unsafe {
        cmd.pre_exec(|| {
            rustix::process::setsid().map_err(std::io::Error::from)?;
            Ok(())
        });
    }
}

pub struct Captured {
    pub status: ExitStatus,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub truncated: bool,
}

impl Captured {
    pub fn ok(&self) -> bool {
        self.status.success()
    }

    pub fn stdout_str(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }

    pub fn stderr_str(&self) -> String {
        String::from_utf8_lossy(&self.stderr).trim().to_string()
    }
}

/// Read up to `max` bytes, then keep draining so the child never blocks on a
/// full pipe.
async fn capture<R: AsyncRead + Unpin>(mut r: R, max: usize) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    // Heap buffer: an array here would be stored inside every future that
    // runs a subprocess and bloat request futures by tens of KiB.
    let mut buf = vec![0u8; 16384];
    let mut truncated = false;
    loop {
        match r.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                let room = max.saturating_sub(out.len());
                if room < n {
                    truncated = true;
                }
                out.extend_from_slice(&buf[..n.min(room)]);
            }
        }
    }
    (out, truncated)
}

pub async fn run(
    mut cmd: tokio::process::Command,
    timeout: Duration,
    max_output: usize,
    stdin: Option<Vec<u8>>,
) -> RpcResult<Captured> {
    if stdin.is_some() {
        cmd.stdin(Stdio::piped());
    }
    let program = format!("{:?}", cmd.as_std().get_program());
    let (mut child, _owned) = spawn_owned(|| cmd.spawn(), |c| c.id()).map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            RpcError::new(
                codes::UNSUPPORTED,
                format!("{program} is not installed or not on PATH"),
            )
        } else {
            RpcError::new(
                codes::COMMAND_FAILED,
                format!("cannot start {program}: {e}"),
            )
        }
    })?;
    if let (Some(data), Some(mut w)) = (stdin, child.stdin.take()) {
        tokio::spawn(async move {
            let _ = w.write_all(&data).await;
        });
    }
    let out = child.stdout.take().expect("stdout piped");
    let err = child.stderr.take().expect("stderr piped");
    let work = async {
        let ((stdout, t1), (stderr, _)) =
            tokio::join!(capture(out, max_output), capture(err, 64 * 1024));
        let status = child.wait().await;
        (status, stdout, stderr, t1)
    };
    match tokio::time::timeout(timeout, work).await {
        Ok((Ok(status), stdout, stderr, truncated)) => Ok(Captured {
            status,
            stdout,
            stderr,
            truncated,
        }),
        Ok((Err(e), ..)) => Err(RpcError::new(codes::COMMAND_FAILED, e.to_string())),
        Err(_) => Err(RpcError::new(
            codes::TIMEOUT,
            format!("{program} did not finish within {}s", timeout.as_secs()),
        )),
    }
}
