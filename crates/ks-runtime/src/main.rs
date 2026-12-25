//! `kernelstudio-runtime`: the KernelStudio systems runtime.
//!
//! Started by the Python integration with its stdin/stdout connected to
//! private pipes that carry the framed protocol (see `ks-protocol`).
//! Diagnostics go to stderr. The process exits when the pipe closes, on
//! `session.shutdown`, on SIGTERM/SIGHUP, or when its parent dies, and stops
//! every process it started before exiting.

// Channel and callback types are spelled out where they are used.
#![allow(clippy::type_complexity)]

mod agents;
mod code;
mod config;
mod data;
mod error;
mod experiments;
mod fs;
mod git;
mod jobs;
mod lsp;
mod outbox;
mod proc;
mod resources;
mod server;
mod settings;
mod templates;
mod term;
mod util;
mod workspace;

use std::os::fd::OwnedFd;

use rustix::fs::{Mode, OFlags};

const HELP: &str = "kernelstudio-runtime — KernelStudio systems runtime

Speaks the KernelStudio framed protocol on stdin/stdout. It is started by
the `kernelstudio` Python package; running it by hand is only useful for
debugging.

Options:
  --version   print the runtime and protocol versions
  --help      print this help";

/// Move the IPC pipes off fds 0/1 and point those at /dev/null and stderr.
/// Every child we spawn then inherits harmless stdio even if a spawn site
/// forgets to redirect, so no child can read or corrupt the protocol stream.
fn take_ipc_fds() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let input = rustix::io::fcntl_dupfd_cloexec(rustix::stdio::stdin(), 3)?;
    let output = rustix::io::fcntl_dupfd_cloexec(rustix::stdio::stdout(), 3)?;
    let null = rustix::fs::open("/dev/null", OFlags::RDWR | OFlags::CLOEXEC, Mode::empty())?;
    rustix::stdio::dup2_stdin(&null)?;
    rustix::stdio::dup2_stdout(rustix::stdio::stderr())?;
    Ok((input, output))
}

type Reader = Box<dyn tokio::io::AsyncRead + Unpin + Send>;
type Writer = Box<dyn tokio::io::AsyncWrite + Unpin + Send>;

/// Non-blocking pipe I/O when the fds are pipes (the normal case); blocking
/// file I/O on the tokio pool otherwise (sockets, files in tests).
fn ipc_streams(input: OwnedFd, output: OwnedFd) -> (Reader, Writer) {
    use tokio::net::unix::pipe;
    let reader: Reader = match input.try_clone().map(pipe::Receiver::from_owned_fd) {
        Ok(Ok(r)) => Box::new(r),
        _ => Box::new(tokio::fs::File::from_std(std::fs::File::from(input))),
    };
    let writer: Writer = match output.try_clone().map(pipe::Sender::from_owned_fd) {
        Ok(Ok(w)) => Box::new(w),
        _ => Box::new(tokio::fs::File::from_std(std::fs::File::from(output))),
    };
    (reader, writer)
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!(
            "kernelstudio-runtime {} (protocol {})",
            server::RUNTIME_VERSION,
            ks_protocol::PROTOCOL_VERSION
        );
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{HELP}");
        return;
    }
    let (input, output) = match take_ipc_fds() {
        Ok(fds) => fds,
        Err(e) => {
            eprintln!("[kernelstudio-runtime] cannot set up IPC pipes: {e}");
            std::process::exit(2);
        }
    };
    proc::init_process_attributes();

    let rt = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .max_blocking_threads(32)
        .thread_name("ks-worker")
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => {
            eprintln!("[kernelstudio-runtime] cannot start async runtime: {e}");
            std::process::exit(2);
        }
    };
    let code = rt.block_on(async move {
        let (reader, writer) = ipc_streams(input, output);
        server::serve(reader, writer).await
    });
    rt.shutdown_timeout(std::time::Duration::from_secs(1));
    std::process::exit(code);
}
