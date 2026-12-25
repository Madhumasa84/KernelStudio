# Architecture

KernelStudio is an IDE that runs inside a notebook output cell. Nothing runs
outside the notebook's own kernel container: no browser extension, no extra
web server, no port, no remote desktop.

```text
 Browser (notebook page)
 ┌─────────────────────────────────────────────────────────────────┐
 │ React + TypeScript frontend (one ES module, loaded by the widget) │
 │ CodeMirror 6 · xterm.js · Zustand · Vite                         │
 └───────────────▲─────────────────────────────────┬───────────────┘
                 │ Jupyter comm (widget custom      │
                 │ messages + binary buffers)       │
 Notebook kernel ┼──────────────────────────────────▼───────────────
 ┌───────────────┴─────────────────────────────────────────────────┐
 │ Python package `kernelstudio`                                    │
 │  providers/ (Kaggle, Colab, Jupyter)  _widget.py (relay)         │
 │  _runtime.py (process + pipes)  experiments.py  adapters/        │
 └───────────────▲─────────────────────────────────┬───────────────┘
                 │ two private pipes: framed protocol v1             │
 ┌───────────────┴─────────────────────────────────▼───────────────┐
 │ Rust runtime `kernelstudio-runtime` (crates/ks-runtime)          │
 │  fs · term (PTY) · proc · res · git · agents · jobs · data ·     │
 │  exp · workspace · settings · templates                          │
 └───────────────────────────────┬─────────────────────────────────┘
                                 │ syscalls, child processes
                       notebook Linux environment
```

## Why three languages

| Layer | Language | Why |
|---|---|---|
| Systems runtime | Rust | PTYs, process supervision, confined file access, flow control, archive validation. These need precise control over file descriptors, signals and memory, and one bug must not take the kernel down with it. The runtime is a separate process, so a crash in it never crashes the notebook kernel. |
| Notebook integration | Python | The only code a notebook runs is Python. Widgets, comms, provider detection (Kaggle, Colab, Jupyter) and the user API (`launch()`, `Experiment`, `export()`) have to live in the kernel. Mature ML libraries (`huggingface_hub`, `kagglehub`, `pyarrow`) are Python too, so adapters call them rather than reimplementing them. |
| Interface | TypeScript | The UI runs in the notebook page. React, CodeMirror 6 and xterm.js are the standard tools for an editor and a terminal in a browser. |

Python is deliberately thin: it starts the runtime, relays bytes, and
describes the platform. It never touches the filesystem on the IDE's behalf
and never parses terminal output.

## Components

### Rust runtime (`crates/ks-runtime`)

One process per IDE session, started by Python with its stdin and stdout
connected to private pipes. It never listens on a socket. On start it moves
the pipes off fds 0 and 1 (`take_ipc_fds`), so no child process can inherit
the protocol stream. It exits when the pipe closes, on `session.shutdown`, on
SIGTERM or SIGHUP, or when its parent dies. Before exiting it stops every
process it started.

Tokio runs with 2 async workers and up to 32 blocking threads. Every
filesystem, git, `/proc` and SQLite call runs on the blocking pool, so a slow
disk (an `fsync` can take seconds on a busy volume) never stalls terminal
streaming.

| Module | Responsibility |
|---|---|
| `server.rs` | Handshake, frame loop, dispatch by namespace, at most 64 requests in flight (more get `busy`), shutdown. |
| `outbox.rs` | One bounded queue (256 frames) drained by one writer task. Frames never interleave, and a slow reader applies backpressure. |
| `fs/confine.rs` | Path resolution beneath a root, one component at a time, each step `openat(O_NOFOLLOW)` relative to a held directory fd. Symlinks are resolved by the same walk, so they cannot leave the root. Swapping a directory for a symlink between check and use cannot redirect the walk. |
| `fs/mod.rs` | List (paged), stat, read, chunked read, revision-checked atomic write, create, copy, move, delete, search, chunked upload. Operates on fds, never on path strings. |
| `fs/watch.rs` | inotify watches on expanded directories (at most 512), for changes only: reads and listings are not reported. Falls back to polling (at most 64 directories, every 3 s) when the kernel refuses watches. Events are coalesced over 150 ms. |
| `term.rs` | PTY terminals with bounded scrollback and credit-based flow control (below). |
| `proc.rs` | Supervisor: every launched process leads its own session. Signals only go to managed ids. The runtime is a child subreaper, so escaped descendants are found and stopped at shutdown. |
| `resources.rs` | cgroup v2/v1-aware CPU and memory, disk, GPU via `nvidia-smi`. Samples only while subscribed; 600-point history ring. |
| `git.rs` | The `git` CLI with argv only, literal pathspecs, hostile-config-safe read calls, and confirmations for remote operations. |
| `agents.rs` | Discovery, versions, install commands, launch in a PTY, optional worktrees. |
| `jobs.rs` | Allowlisted Python adapter queries and download jobs with progress, cancellation and timeouts. |
| `data.rs` | Streaming CSV/JSONL previews and sampled statistics; read-only dataset listing. |
| `experiments.rs` | Queries, comparisons and exports over the SQLite database that the Python `Experiment` API writes. |
| `workspace.rs` | Manifest-based export and validated restore. |
| `settings.rs`, `templates.rs` | JSON settings in the data directory; project templates embedded in the binary. |

### Protocol crate (`crates/ks-protocol`)

The frame codec and message types, shared by the runtime and its tests and
mirrored in `python/kernelstudio/_protocol.py` and
`frontend/src/lib/transport.ts`. See [docs/PROTOCOL.md](docs/PROTOCOL.md).

### Python package (`python/kernelstudio`)

* `providers/`: one `NotebookProvider` per platform. Each one describes
  workspace roots, transports, resources, session limits, persistence,
  restrictions and known incompatibilities, and decides which features are
  enabled, with a reason when one is not. The runtime enforces those gates
  (`feature_disabled`). The frontend shows the reason instead of a broken
  control.
* `_runtime.py`: finds the bundled binary, starts it, matches responses to
  requests, and reports stderr when the runtime fails.
* `_widget.py`: the anywidget `IDEWidget` and the relay. Browser to runtime,
  it accepts only `req` and `note` messages with valid ids and method names,
  and refuses ids in the `py:` namespace that Python reserves for itself.
  Runtime to browser, it batches messages with binary comm buffers. The
  standard sender spaces batches about 16 ms apart under load. In Colab
  the active browser retrieves batches in [widget callbacks](docs/PROTOCOL.md#widget-link).
  The frontend confirms receipt once it matches a reply to a pending request.
* Kaggle uses `_kaggle_widget.py` and `_kaggle.js` with the same pull relay.
  The scoped JavaScript output waits for stock controls to attach. It sends
  one request at a time, encodes attachments as base64, clears values on
  idle and stops on timeout without replay. Widget state can contain data
  in transit. Do not enter credentials.
* `_studio.py`: `Studio` / `launch()` lifecycle, `export()` and `restore()`.
* `experiments.py`: the `Experiment` API (SQLite, no server).
* `adapters/`: scripts run by the runtime as child processes, speaking JSON
  lines on stdout (`hub`, `kaggle`, `data`).

### Frontend (`frontend/`)

React 18 and Zustand. CodeMirror 6 for editing, `@codemirror/merge` for
side-by-side diffs, xterm.js with the fit and search addons. The
build is one ES module plus one CSS file, which the Python package ships in
`static/`. It has no chunks: notebook frontends load the module from a
`blob:` URL, where relative chunk imports cannot resolve. Heavy panels (Git,
models and datasets, experiments) use `React.lazy`, so they render only when
opened, but their code is part of the one module.

`lib/transport.ts` speaks the same protocol over the widget channel.
`lib/subshell.ts` asks JupyterLab for a kernel subshell for the IDE's own
widget, so its messages do not wait for a running cell
(docs/IPYKERNEL_LATENCY.md).
`lib/terminals.ts` owns the xterm instances, acknowledgements and replay.
`lib/files.ts` owns open buffers, revisions, autosave and conflict handling.

## Session lifecycle

1. `kernelstudio.launch()` picks a provider (`detect_provider`) and builds the
   session config: roots, data directory, feature gates, extra `PATH`.
2. Python starts `kernelstudio-runtime`, sends `hello` with the config, and
   waits for `welcome` (5 ms median, see docs/PERFORMANCE.md).
3. The widget is displayed. The browser view sends its own `hello` to the
   relay. The relay gives the session to one view: the first one, a view the
   user has focused, or one that asks to take over ("Use it here"). Other
   views of the same output show "inactive". Only the active view's messages
   are forwarded.
4. On reconnect (page reload, a second tab), the view re-attaches to every
   terminal and replays its scrollback exactly (see below).
5. `studio.close()`, kernel shutdown or kernel restart closes the pipe. The
   runtime stops every managed process group, sweeps re-parented
   descendants, and exits. The JupyterLab end-to-end test checks that 0
   runtime processes remain.

## Terminal data path and flow control

```text
PTY ──read (≤64 KiB)──▶ reader thread ──bounded chan (4)──▶ stream task ──▶ outbox ──▶ pipe ──▶ relay ──▶ browser
                                                         │                                              │
                                                   scrollback ring ◀──────────── term.ack (credits) ────┘
```

* The reader thread stops reading when its channel is full. The kernel PTY
  buffer then fills and the program blocks on write: natural backpressure.
* The stream task merges output that is already queued into one frame
  (up to 64 KiB), adds it to a 2 MiB scrollback ring, and forwards it while
  at most 1 MiB is unacknowledged. The browser acknowledges every 16 KiB, or
  after 200 ms for a trickle.
* Beyond the window, the terminal is *lagged*. Output still lands in the ring,
  so the program keeps running, but reads are rate-limited to 32 MiB/s. Once
  the client has caught up (≤16 KiB unacknowledged) it receives one
  `term.resync` with the newest 256 KiB instead of the backlog. A flooding
  terminal therefore cannot fill the shared outbox or starve other terminals.
  Memory per terminal is bounded by the ring.
* The ring records the terminal size at every resize. `term.attach` and
  `term.resync` return those sizes, and the frontend replays segment by
  segment (resize, write, resize, write), so full-screen programs redraw
  correctly after a reconnect.

## Files, revisions and agents

Every file read returns a `revision` (inode, size and ctime to the
nanosecond; ctime cannot be set back by `touch`). Saving sends the
revision it was based on. If the file changed on disk (an agent edited it),
the write fails with `conflict`, and the editor offers a diff, reload or
overwrite. Writes go to a temporary file in the same directory, are fsynced
and renamed into place, keeping the file mode and writing through symlinks
that stay inside the root.

## Providers and capability gating

Feature names: `terminal`, `agents`, `git`, `models`, `datasets`,
`experiments`, `workspace`. The provider decides each gate. Examples: on
Colab the terminal and agents are off unless the user confirms permission and a positive compute-unit balance
(`launch(colab_paid_runtime=True)`), and the reason is shown. A Kaggle session
with internet switched off keeps every local feature, while network actions
fail with the platform's own explanation. `python -m kernelstudio
capabilities` prints the full report.

## Persistence

The runtime's private data (settings, `experiments.db`, adapter scratch)
lives in the provider's data directory (`/kaggle/working/.kernelstudio` on
Kaggle). That directory is never offered for export as a file. Experiments
and settings are exported as their own manifest entries. Workspace export is
manifest-based and reviewed by the user; see SECURITY.md.

Nothing can restore a running process, live GPU memory or terminal sessions
from an archive. Restore brings back files, experiments and (optionally)
settings.

## Design decisions

* **Git through the CLI**, not gix or git2. The CLI keeps the user's
  credential helpers, SSH configuration, `gh auth`, hooks and worktree
  semantics exactly. gix cannot push. git2 would add libgit2 and OpenSSL to
  the wheel. Git is present on every supported platform.
* **Pipes, not a socket.** Only the process that started the runtime can talk
  to it. There is nothing to authenticate and nothing to expose.
* **SQLite for experiments, no endpoint.** Any process (a training script in
  a terminal, a notebook cell) writes the same WAL-mode database, located
  through `KERNELSTUDIO_DATA_DIR`.
* **Agents run as their own CLIs.** KernelStudio does not parse their output,
  use private protocols, add permission-bypass flags or read their
  credential files.
* **Language servers behind the runtime.** An installed Python language
  server runs as a child of the runtime, never on an external backend. The
  frontend does not get a pipe to it: it calls typed `lsp.*` methods with
  `(root, path)`, and the runtime writes the server's messages
  (docs/PROTOCOL.md). Confinement, limits and the choice of server stay in
  one place that the browser cannot go around.
