# KernelStudio protocol, version 1

Two links carry the same messages:

* **Runtime link**: Python ⇄ `kernelstudio-runtime`, over the runtime's
  stdin and stdout pipes, as length-prefixed frames.
* **Widget link**: browser ⇄ Python, over the anywidget comm or the Kaggle adapter. Messages are
  batched JSON with binary comm buffers or base64 on Kaggle.

The reference implementations are `crates/ks-protocol/src/lib.rs` (Rust),
`python/kernelstudio/_protocol.py` and `python/kernelstudio/_widget.py`
(Python), and `frontend/src/lib/transport.ts` (TypeScript).

## Versioning

`PROTOCOL_VERSION` is `1`. The client puts it in `hello`. A runtime that
speaks another version answers with a `protocol.error` event and exits.
Adding a method, an optional parameter or a result field is compatible.
Removing or renaming any of them, or changing framing, requires a new
version. Runtime and Python package ship together in one wheel, so both
sides always match in a release. The check guards against a stale binary
found through `KERNELSTUDIO_RUNTIME` or `PATH`.

## Framing (runtime link)

```text
+----------------+----------------+-------------------+----------------------+
| total_len: u32 | json_len: u32  | json (UTF-8)      | attachment (bytes)   |
| big-endian     | big-endian     | json_len bytes    | total_len-4-json_len |
+----------------+----------------+-------------------+----------------------+
```

`total_len` counts everything after its own four bytes.

| Limit | Value | On violation |
|---|---|---|
| `total_len` | ≤ 8 MiB (`MAX_FRAME_LEN`) | fatal: the stream is closed |
| `json_len` | ≤ 2 MiB and ≤ `total_len - 4` | fatal |
| `total_len` | ≥ 4 | fatal |
| request id | 1–128 chars of `[A-Za-z0-9:_.-]` | the frame is refused |
| method/event name | 1–64 chars of `[a-z0-9._]`, no leading or trailing `.` | the frame is refused |

A fatal error means the byte stream can no longer be trusted. The runtime
sends `protocol.error` with `"fatal": true` and exits (exit code 3), stopping
everything it started. A frame that is well-formed but carries invalid JSON
or an invalid message gets an error response when its id could be read
(code `protocol`), and otherwise a `protocol.error` event. The runtime keeps
running in both cases. The Rust decoder is property-tested to never panic on
arbitrary input.

Attachments carry raw bytes (terminal output, file chunks, uploads), so
binary data is never base64-encoded.

## Messages

Every JSON part is an object tagged by `t`. Unknown fields are refused.

| `t` | Direction | Fields | Meaning |
|---|---|---|---|
| `hello` | client → runtime | `protocol`, `client`, `config` | First frame. `config` is the session configuration (below). |
| `welcome` | runtime → client | `protocol`, `runtime`, `pid`, `info` | Reply to `hello`. `info` includes the resolved roots. |
| `req` | client → runtime | `id`, `m`, `p` | Request; exactly one `res` with the same `id` follows. |
| `note` | client → runtime | `m`, `p` | Fire-and-forget: `term.input`, `term.ack`. Never refused for load. |
| `res` | runtime → client | `id`, `ok`, `r` or `e` | Result or error. |
| `evt` | runtime → client | `e`, `p` | Unsolicited event. |

Request ids beginning with `py:` are reserved for the Python integration's
own requests. The relay refuses them from the browser, so a page cannot
intercept Python's responses.

### Session configuration (`hello.config`)

| Field | Type | Meaning |
|---|---|---|
| `roots` | `[{id, path, writable, label?}]` | Directories the IDE may operate on. Clients address files as `(root id, relative path)`, never by absolute path. |
| `data_dir` | path | Private runtime state (settings, `experiments.db`, adapter scratch). |
| `python` | path, optional | Interpreter for adapters and for running `.py` files. |
| `provider` | object | Platform description, echoed back to clients. |
| `features` | `{name: {enabled, reason?}}` | Capability gates. A missing entry means enabled. |
| `extra_path` | `[path]` | Directories searched for agent CLIs and prepended to terminal `PATH`. |

### Errors

```json
{"code": "conflict", "message": "…", "hint": "What the user can do", "details": {}}
```

| Code | Meaning |
|---|---|
| `bad_request` | Parameters missing, malformed, or of the wrong type. |
| `unknown_method` | No such method. |
| `not_found` | File, terminal, job or run does not exist. |
| `already_exists` | Target exists and overwriting was not requested. |
| `permission_denied` | The OS refused. |
| `read_only` | The root is read-only (e.g. `/kaggle/input`). |
| `outside_workspace` | The path would leave its root (traversal, absolute path, escaping symlink). |
| `conflict` | The file changed since the revision the client based its edit on. |
| `too_large` | Over a size limit (read, preview, frame). |
| `unsupported` | Not possible on this platform (e.g. no `nvidia-smi`). |
| `feature_disabled` | The provider disabled this feature. `message` gives the reason. |
| `confirmation_required` | Destructive or remote action: repeat with `"confirm": true` after asking the user. |
| `busy` | More than 64 requests in flight. Retry later. |
| `timeout`, `cancelled` | The operation did not finish. |
| `io` | Other filesystem error. |
| `command_failed` | An external command (git, an adapter, an installer) failed. Its output is in `details`. |
| `internal` | A bug. Please report it. |
| `protocol` | Malformed message. |
| `unavailable` | Widget link only: the relay could not reach the runtime (stopped or restarting). |

## Methods

Every method's parameters are a Rust struct with
`#[serde(deny_unknown_fields)]` in the module named below. Misspelled or
extra parameters fail with `bad_request` instead of being ignored.

| Namespace | Methods | Module |
|---|---|---|
| `session` | `info`, `ping`, `shutdown` | `server.rs` |
| `fs` | `roots`, `list`, `stat`, `read`, `read_chunk`, `write`, `create`, `move`, `copy`, `delete`, `search`, `watch`, `unwatch`, `upload_begin`, `upload_chunk`, `upload_finish`, `upload_cancel` | `fs/mod.rs` |
| `term` | `create`, `list`, `attach`, `resize`, `rename`, `close`; notes `input`, `ack` | `term.rs` |
| `proc` | `list`, `signal` | `proc.rs` |
| `res` | `snapshot`, `subscribe`, `unsubscribe` | `resources.rs` |
| `git` | `status`, `init`, `clone`, `branches`, `switch`, `create_branch`, `diff`, `show`, `log`, `stage`, `unstage`, `discard`, `commit`, `set_identity`, `fetch`, `pull`, `push`, `worktree_list`, `worktree_add`, `worktree_remove` | `git.rs` |
| `agents` | `list`, `install`, `launch`, `sessions`, `stop`, `restart` | `agents.rs` |
| `adapter`, `jobs` | `adapter.query`; `jobs.start`, `jobs.list`, `jobs.log`, `jobs.cancel` | `jobs.rs` |
| `data` | `sources`, `stat`, `preview` | `data.rs` |
| `exp` | `list`, `runs`, `metrics`, `artifacts`, `export`, `delete_run` | `experiments.rs` |
| `workspace` | `plan`, `export`, `restore_plan`, `restore` | `workspace.rs` |
| `settings` | `get`, `set` | `settings.rs` |
| `templates` | `list`, `create` | `templates.rs` |
| `code` | `lint`, `format` | `code.rs` |
| `lsp` | `start`, `stop`, `complete`, `describe`, `hover`, `definition`; notes `open`, `change`, `close` | `lsp.rs` |

### Confirmation

These requests fail with `confirmation_required` unless they carry
`"confirm": true`. Clients must ask the user first; the frontend does so in a
dialog that names the target.

| Method | When |
|---|---|
| `fs.delete` | always |
| `fs.move` | when it would replace an existing file (`overwrite: true`) |
| `term.close` | while a program runs in it (a shell running a foreground job, or any run/snippet/agent terminal) |
| `proc.signal` | `action: "kill"` (SIGKILL); interrupt and terminate do not need it |
| `git.clone`, `git.fetch`, `git.pull`, `git.push` | always (remote operations; they run in a visible terminal) |
| `git.discard`, `git.worktree_remove` | always |
| `agents.install` | always (shows the exact install command) |
| `jobs.start` | always (downloads; the size estimate is shown first) |
| `adapter.query` | destructive queries (`hub.remove`) |
| `exp.delete_run` | always |
| `workspace.export`, `workspace.restore` | when overwriting existing files |

`fs.copy` never overwrites (it returns `already_exists`).

## Files and revisions

* Paths are `{root, path}` with `path` relative to the root (`""` is the
  root). `..` components and absolute paths are refused with
  `outside_workspace`. Symlinks are followed only while they stay inside the
  root.
* `fs.list` pages: `offset`, `limit` (default 500, max 5000). The result
  includes `total`.
* `fs.read` returns up to 6 MiB with a `revision`; `fs.read_chunk` returns up
  to 4 MiB from `offset` as the attachment.
* `fs.write` takes `content` (UTF-8) or an attachment, plus
  `expected_revision`. If the file's current revision differs, it fails with
  `conflict`, unless `force: true`, which the editor sends only after the user
  chooses to overwrite. Writes are atomic (temporary file, fsync, rename).
* Uploads: `fs.upload_begin {root, path, size, overwrite?}` →
  `{upload_id, chunk_size}`; `fs.upload_chunk {upload_id, offset}` with the
  bytes as attachment, strictly sequential; `fs.upload_finish` fsyncs and
  renames into place. At most 16 uploads at once.
* `fs.watch {root, path}` subscribes to one directory (non-recursive).
  Changes arrive as `fs.changed`. Reading a file or listing the directory
  is not a change.

## Terminals

* `term.create {kind?, name?, cwd?, file?, code?, lang?, cols?, rows?}`:
  `kind` is `shell` (default), `run` (run `file`), `snippet` (run `code` with
  the interpreter for `lang`) or `agent` (created by `agents.launch`).
  At most 32 terminals.
* A `run` also takes its configuration: `args` (strings added after the
  file, at most 256), `env` (an object of variables added to the
  environment, at most 64, names of letters, digits and `_`),
  `interpreter` (the command that is given the file, such as
  `["python3.11", "-X", "dev"]`, in place of the one the file's extension
  picks) and `cwd` (the folder to run in, in place of the file's folder).
  Every string is one argument: nothing passes through a shell. With any
  other `kind`, `args`, `env` and `interpreter` are a `bad_request`. The
  terminal's `meta.run` is the `{root, path}` of the file, for running it
  again. The frontend keeps each file's configuration in the settings
  under `run`. That key stays local: `workspace.export` leaves it out of
  the archive's settings, and `workspace.restore` keeps the local one.
* Output: `evt term.data {id}` with the bytes as attachment. The client acks
  with `note term.ack {id, bytes}`. The frontend acks every 16 KiB, or after
  200 ms when fewer bytes arrived, so a trickle does not cost a message per
  keystroke.
* Flow control: at most 1 MiB unacknowledged per terminal. Beyond that the
  terminal is lagged (see ARCHITECTURE.md). When the client has caught up to
  within 16 KiB, it receives `evt term.resync {id, sizes}` whose attachment
  is the newest ≤256 KiB of scrollback (starting at a line boundary when one
  is near). The client must reset the terminal and replay it.
* `term.attach {id}` returns the whole scrollback (≤2 MiB) as the attachment
  and `sizes`, and resets the credit window. Clients use it on reconnect.
* `sizes` is a list of `[offset, cols, rows]`: the terminal size from that
  byte offset of the attachment on. The first entry has offset 0. Replay
  writes each segment after resizing to its size, then fits the terminal to
  the view.
* Input: `note term.input {id, data}` (UTF-8 text) or with an attachment.
  Errors on notes come back as `evt note.error {method, code, message}`.
* `evt term.exit {id, code, signal}`; for agents also
  `evt agent.exited {terminal, meta, code}`.

## Code tools

The linters and formatters are the ones installed in the notebook's
environment; the runtime installs nothing. They are found on the search
path of a terminal, so a tool of the kernel's virtual environment comes
first. A tool gets the text on standard input, runs in the file's folder,
reads the project's own configuration from there, and is stopped after 30
seconds. Only tools that are configured by data run this way: a linter that
loads plugins from the project would run the project's code when a file is
merely opened.

* `code.lint {root, path}` checks the file as it is on disk (at most
  2 MiB) and returns `{path, revision, tool, problems, truncated, hint?}`.
  `revision` is the file's revision that was checked, so a client can drop
  an answer for text it no longer shows. `tool` is `"ruff"` for `.py` and
  `.pyi` files, and `null` with empty `problems` for any other file, a
  binary file, or when ruff is not installed (`hint` then says what to
  install). Each problem is `{line, col, end_line, end_col, severity,
  code, message}`: lines and columns count from 1, columns in characters
  (code points, not UTF-16 units or bytes); `severity` is `"error"` for
  syntax errors and undefined names and `"warning"` otherwise; `code` is
  the rule (`F401`) or `null`. At most 1000 problems, in file order.
* `code.format {root, path}` with the text to format as the attachment
  returns `{tool, changed}` and, when `changed`, the formatted text as the
  attachment. `path` names the file the text belongs to; nothing is read
  from or written to it. Python is formatted by `ruff format`, or by
  `black` when ruff is not installed; Rust by `rustfmt`, with the edition
  of the nearest `Cargo.toml` that names one (2021 otherwise). Any other
  file type, or a missing tool, is `unsupported` with a hint; text the
  tool cannot parse is `command_failed` with the tool's message.

## Language servers

A Python language server that is installed in the notebook's environment
gives completion, problems, hover and definitions. The runtime installs
nothing. It uses the first of `basedpyright-langserver`, `pylsp` and
`jedi-language-server` on the search path of a terminal, runs one for each
workspace root, and speaks the Language Server Protocol (LSP) with it over
its standard input and output. The process is listed by `proc.list` with
the kind `language server`.

The client does not send LSP messages. It names files as `{root, path}`,
the runtime checks the path and writes the message. A position is
`{line, character}` as in LSP: both count from 0, `character` in UTF-16
units.

* `lsp.start {root}` starts the server of a root, or finds it running, and
  returns `{server, capabilities}` with the parts of LSP's
  `ServerCapabilities` that are used here. Files that a former page left
  open are closed. Without an installed server the answer is
  `{server: null, hint}`. Where the provider disables terminals, it is
  `feature_disabled`.
* `lsp.stop {}` stops the servers of all roots.
* Notes `lsp.open {root, path, version, text}`,
  `lsp.change {root, path, version, changes}` and `lsp.close {root, path}`
  keep the server's copy of a file current. `changes` is a list of
  `{range?, text}`, applied in order; without `range`, `text` is the whole
  file. Only `.py` and `.pyi` files are accepted, at most 200 at a time.
  Without a running server the notes do nothing.
* `lsp.complete {root, path, position, trigger?}` returns
  `{list, isIncomplete, items, itemDefaults?}`, the fields of LSP's
  `CompletionList` that an editor inserts from (at most 500 items).
  `lsp.describe {root, list, index}` returns the `{documentation}` of one of
  them, or `not_found` when `list` is no longer the newest list.
* `lsp.hover {root, path, position}` returns `{hover}`, which is `null` or
  `{contents: {kind, value}, range?}`.
* `lsp.definition {root, path, position}` returns `{targets}`, at most 20.
  A target inside a root is `{root, path, position}`. One outside every root
  is `{outside, position}`: `outside` is an absolute path to show. It cannot
  be opened.
* A newer `complete`, `hover` or `definition` request replaces a waiting one
  of the same kind, which then fails with `cancelled`. A server that does not
  answer in 30 seconds is a `timeout`.
* `evt lsp.problems {root, path, version, server, problems, truncated}`
  gives everything the server has to say about an open file. `version` is
  the text it is about; a client drops a report about another version.
  A problem is `{range, severity, code, source, message}` with severity 1
  (error), 2 (warning) or 3 (information). At most 1000.
* `evt lsp.exited {root, server, message}` says that a server ended which
  nobody asked to stop through `lsp.stop`: it crashed, broke the protocol,
  stopped reading, or was stopped in the Processes panel. The runtime does
  not start it again by itself.

A message from a server may have 8 MiB. A larger one is dropped, and the
requests that wait for an answer fail with `too_large`. At most 256
messages or 16 MiB wait for the server to read them. A server is stopped
when it has had no open file for 10 minutes, and with the runtime. Closing
the page does not close its files: the server then stays until the page
comes back or the kernel stops.

All text from a server is untrusted. It repeats what is written in the
project and in installed packages.

## Events

| Event | Payload |
|---|---|
| `term.data`, `term.resync`, `term.exit` | see above |
| `fs.changed` | `{changes: [{root, path}]}`: watched directories that changed, coalesced over 150 ms |
| `res.sample` | one resource sample per interval while subscribed (≥ 1 s). The widget link forwards it only while a page is there ([below](#periodic-events-and-idle-kernels)) |
| `lsp.problems`, `lsp.exited` | [see above](#language-servers) |
| `job.progress`, `job.finished` | download progress and result |
| `agent.started`, `agent.exited` | agent session lifecycle |
| `workspace.progress` | export/restore progress |
| `note.error` | a note failed |
| `protocol.error` | malformed input; `fatal: true` precedes exit |

## Widget link

The browser sends one JSON object per comm message, with binary buffers:

| `k` | Fields | Meaning |
|---|---|---|
| `hello` | `view`, `focused` | A view (output cell rendering) wants the session. |
| `takeover` | `view` | The user chose "Use it here". |
| `batch` | `view`, `msgs` | Protocol messages (`req`/`note` only). A message's `a` field indexes the comm buffer that is its attachment. |
| `pull` | `view`, `woken` | In Colab and on Kaggle the active browser requests one queued batch. An empty batch completes the pull when nothing is ready. On Kaggle `woken: true` marks a pull that answers a wake-up (below). |
| `received` | `view` | The active frontend matched a reply to an outstanding request. Diagnostic only. |
| `present` | `view` | The page is on screen and has had nothing else to send ([below](#periodic-events-and-idle-kernels)). |
| `restart`, `close` | `view` | Restart or stop the runtime. |

Python answers `welcome {view, info}` to the view that holds the session, or
`inactive {view}` to any other. One view holds the session: the first to say
hello, a view the user has focused, or one that takes over. Messages from
other views are dropped and answered with `inactive`. After
`launch(repo=...)`, `info.repo` names a repository (`owner/name` or a URL);
the frontend offers once per rendering to open it, through `git.clone` and
its confirmation. Runtime-to-browser
traffic is `batch {view, msgs}` with attachments as buffers. The default sender spaces batches about 16 ms apart. A batch contains up to 256 messages with a 4 MiB target. A single larger protocol packet can exceed that target.

### Periodic events and idle kernels

A Jupyter server can stop kernels that have been idle for a while, and
JupyterHub's idle culler stops whole servers by the activity they report.
Both count a kernel's last output, so output that nobody reads must not
look like use.
`res.sample` is the one event the runtime sends on a timer. Python forwards
it only while a page was heard from in the last 120 seconds (any message
from any view counts), or while a notebook cell is running: a busy kernel is
in use, and a kernel without subshells cannot hear the page until the cell
ends. Otherwise the sample is dropped. The runtime keeps its own history,
which `res.subscribe` returns, so a page that is shown again asks for it.

Where output is pushed (JupyterLab, Notebook 7), the welcome carries
`present_ms`. A page that is visible and has sent nothing for that long sends
`present {view}`; a hidden page stays silent. Colab and Kaggle get no
`present_ms`: there a page is heard when it fetches output, and a timer
would make an open but idle page send frames.

Events that follow what the user's programs do (`term.data`, `fs.changed`,
job and agent events) always travel, as the output of a running cell would.

Colab adds `pull: true` to the widget welcome. In this mode Python returns a queued batch only inside a pull callback. The visible frontend checks every 100 ms for outstanding requests or a request in the previous ten seconds. A pull without a reply can be retried after ten seconds. When the queue fills, the relay drops the queued data and releases the view so the reader can continue serving Python. Reattach and check file revisions before retrying a write whose outcome is unknown. See [Colab evidence](COLAB_VALIDATION.md).

### Kaggle stock widgets

Kaggle's notebook cannot load anywidget, so the adapter talks through hidden
stock controls. The browser writes a frame `[seq, message, buffers]` (base64
attachments) into a text control, and Python answers
`[seq, message or null, buffers]` in a label. Notebooks typeset the text of a
label as TeX, so the reply's JSON writes backslashes, carriage returns and
`$` as `\u` escapes. A null reply acknowledges a
frame that has no response. The browser allows one outstanding frame and
stops on a timeout (120 s) without replay. The existing relay retains view
ownership and filters runtime requests.

Kaggle's kernel has no subshell and its notebook sends one widget update at
a time, so every frame costs a full round trip of that link (about half a
second in the recorded rc2 session). The link is therefore used as an
exchange, which the welcome announces with `exchange: true`:

* **A reply carries output.** The reply to a `batch` frame is a `batch` with
  everything that is ready. Python waits up to 100 ms for the runtime to
  answer the frame's requests and, when the frame carries `term.input`,
  for output to arrive and then pause for 25 ms. A frame that asks for
  nothing is answered at once.
* **One frame per round trip.** While a frame is on its way the browser
  sends nothing. What gathers meanwhile goes in the next frame, at most 200
  messages, so typing costs one frame per round trip instead of one per key.
* **Wake-up.** Python cannot send on its own. When output is queued and no
  frame is being answered, it raises a counter in a third hidden label:
  once, until the output is fetched, and again after 2 s if more arrives.
  The adapter passes that on as `{k: "wake"}` and the frontend answers with
  `pull {woken: true}`. `res.sample` and `fs.changed` events do not raise
  the counter. They travel with the next frame, so an open page that
  nobody uses sends nothing.
* **Polling fallback.** Until a wake-up has reached the page, the frontend
  polls as in Colab. A hidden page sends no pull, and asks once when it is
  shown again.
* **Timing.** A frame may carry a fourth element
  `[seq, queue_ms, round_trip_ms]` about an earlier frame: how long it
  waited in the browser and how long its reply took. Python checks the
  values and adds its own handling time.
  `Studio.frontend_status()["transport"]` reports p50, p95 and max of
  `queue_ms`, `round_trip_ms`, `kernel_ms` and `link_ms` (the round trip
  without the kernel's part), with the number of frames and wake-ups.
* **Clearing.** Both synchronized values are cleared 250 ms after a reply
  that no frame followed. Until then payloads can appear in synchronized
  widget state. Use only synthetic private data.

This has been verified against a local model of the link only
(`e2e/slowlink.mjs`). Whether Kaggle's notebook delivers the wake-up is
recorded by step 8b of the quickstart notebook (`woken_pulls`).
