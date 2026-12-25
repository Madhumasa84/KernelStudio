# Security

## Experimental Kaggle transport

Use a private notebook with synthetic data. Do not enter credentials, sign
in to coding agents or mount sensitive datasets. The standard controls
temporarily synchronize input and replies, including terminal text and
base64 attachments. Clearing controls after delivery cannot erase a copy
already saved by the host. Review outputs and widget state before sharing.

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a
vulnerability** button on this repository's Security tab (private
vulnerability reporting). Do not open a public issue. We aim to acknowledge
reports within 5 working days and to publish a fix and advisory for
confirmed issues. Credit is given unless you ask otherwise.

Supported versions: the latest release. Before 1.0, fixes are not backported.

## What KernelStudio is, from a security point of view

KernelStudio gives **you** a terminal, an editor and coding agents inside
**your own** notebook session. Everything it runs, runs as the notebook
user, with the notebook's permissions. It is a convenience layer over
capabilities the notebook already grants (a Python cell can already run
`subprocess.run("bash")`). It is not a sandbox.

> **No operating-system sandboxing is implemented.** KernelStudio does not
> confine terminals, agents or the programs you run with namespaces,
> seccomp or containers. A coding agent you launch can read and change
> anything the notebook user can, including files outside the workspace
> roots and environment variables such as API keys you set. The agents' own
> permission prompts and safety settings are the controls that apply to
> them. KernelStudio keeps those controls and never adds flags that bypass
> them.

The workspace roots confine **the IDE's own file operations** (explorer,
editor, uploads, export). They do not confine programs you run in a
terminal.

## Threat model

### Assets

* Credentials in the notebook environment: platform secrets, API keys in
  environment variables, `~/.ssh`, Git credential helpers, agent sign-in
  files (`~/.claude`, `~/.codex`, …), `kaggle.json`, Hugging Face tokens.
* Workspace files, and especially unsaved or agent-edited work.
* The notebook session's compute and quota.

### Trust boundaries and adversaries

| Boundary | Adversary | What they control |
|---|---|---|
| Browser → kernel (widget comm) | Script or content in the notebook page; a stale output cell; a second browser tab | Arbitrary widget messages |
| Content rendered by the IDE | Files, Markdown, CSV/JSON, images, SVG, terminal output, Git output, model cards, dataset metadata | Bytes displayed in the UI |
| Archives | A workspace archive from someone else | Every byte of the zip |
| Repositories | A cloned repository | `.git/config`, hooks, attributes, file names |
| Downloaded models and datasets | A model or dataset author | Files, and code (`trust_remote_code`) |
| Kernel ↔ runtime pipe | Code running as the notebook user | Nothing KernelStudio can defend: same user |

Out of scope: an attacker who already runs code as the notebook user, the
notebook platform itself, and the security of the agents' own services.

## Controls

### IPC and messages

* The runtime talks only over two private pipes inherited from the Python
  process that started it. There is no socket and no port, and therefore no
  network endpoint to attack or authenticate.
* Framing is strict. Frames over 8 MiB, JSON over 2 MiB and inconsistent
  lengths are fatal: the runtime stops everything it started and exits.
  Ids and method names are validated, and unknown fields are refused. The
  decoder is property-tested never to panic. A fuzz test sends thousands of
  hostile requests to the real binary (`tests/fuzz.rs`).
* The relay accepts only `req` and `note` from the browser, only from the
  view that holds the session, and refuses ids in the `py:` namespace that
  Python uses for its own requests.
* At most 64 requests run at once (more get `busy`). Output goes through one
  bounded queue. Per-terminal flow control bounds memory however much a
  program prints.

### Files

* Clients address files as `(root id, relative path)`. Absolute paths and
  `..` are refused. Resolution walks one component at a time with
  `openat(O_NOFOLLOW)` relative to held directory fds. Symlinks are resolved
  by the same walk and refused if they leave the root. Swapping a directory
  for a symlink mid-operation cannot redirect it (no path TOCTOU). Opening a
  FIFO never blocks. Deletion, copy and folder sizes never follow links.
  Search and the export review find entries by name and list one only after
  resolving it again. Where a path leaves the runtime (a terminal's starting
  folder, Git, a job's arguments, the kernel's file watcher), it is resolved
  first and then passed by name.
* Read-only roots (`/kaggle/input`) refuse every write.
* Writes are revision-checked and atomic. A file changed by an agent since
  you opened it is never silently overwritten: the editor shows a conflict
  with a diff.
* Reads, previews, searches, uploads and listings all have size and count
  limits (docs/PROTOCOL.md).

### Rendering untrusted content

* Markdown is rendered with DOMPurify: no scripts, event handlers, inline
  styles, forms, iframes, remote images or `javascript:` links, and no
  `class` or `id` from the file, so content cannot look like part of the
  IDE.
* A saved notebook (`.ipynb`) is shown read-only and nothing in it runs.
  Its Markdown and HTML outputs go through the same sanitizer. Pictures
  are `data:` URLs built from checked base64, and SVG is shown only inside
  `<img>`. Outputs that need scripts (widgets, interactive plots) are left
  out with a note. Text outputs are shown as text without their escape
  sequences.
* Images and video are shown through `<img>`/`<video>` from `blob:` URLs. SVG
  inside `<img>` cannot run script. Size limits apply (50 MB images, 300 MB
  video).
* CSV, JSON, logs, Git output and adapter results are rendered as text, never
  as HTML.
* Terminal: titles set by programs are ignored, window manipulation is off
  (xterm.js defaults), proposed APIs are off, and output never opens links
  or windows by itself.

### Processes

* Termination controls exist only for processes KernelStudio launched,
  addressed by its own managed id. A client can never name an arbitrary
  pid. Force-kill needs confirmation. There are no system-wide process
  controls.
* Every launched process leads its own session. The runtime is a child
  subreaper. On close, kernel shutdown or kernel restart it stops every
  managed process group and sweeps re-parented descendants. The JupyterLab
  end-to-end test checks that no runtime remains after kernel shutdown.
* Commands are built from argument vectors, never shell strings, with stdin
  from `/dev/null`, bounded output capture and timeouts.
* Linting and formatting (`code.lint`, `code.format`) run the `ruff`,
  `black` or `rustfmt` that is installed in the notebook's environment,
  with the text on stdin. They read the project's configuration files.
  Only tools that are configured by data are run this way, because lint
  runs when a file is opened: a tool that loads plugins from the project
  would run a cloned repository's code before you chose to run anything.
  The formatter's answer goes to the editor buffer; the runtime writes
  nothing.
* A Python language server (`lsp.*`) reads the whole project as soon as one
  of its files is open, so only servers that can do so without running it
  are started: basedpyright, pylsp and jedi-language-server.
  * They start outside the project's folder, so that the project's
    `json.py` is not imported as theirs, and are given the notebook's own
    interpreter, so that a `.venv/bin/python` in a cloned repository is not
    run. pylsp's mypy, pylint, flake8 and rope plugins, which can load code
    that a project names, are off. rust-analyzer runs build scripts and is
    not offered.
  * It is a child process on pipes. KernelStudio opens no port for it,
    and none of the three downloads anything when it starts. The `pyright`
    package does, and is not used.
  * The browser never sends it a message of its own: the runtime checks each
    path as for any other file, and writes the message. A definition outside
    the workspace is shown as text and cannot be opened.
  * Hover and completion texts are content of the project and its packages,
    and pass through the same sanitizer as Markdown.
  * It starts only where the provider allows terminals.
* A file's run options (arguments, environment, working folder,
  interpreter) are your own command line, as in a terminal. They are stored
  as plain text with the settings (`.kernelstudio/settings.json` at the top
  of the workspace), so do not put a secret in them. A workspace export
  leaves them out, and restoring an archive's preferences keeps yours: an
  archive cannot bring a command for **Run**. See residual risk 8 for a
  workspace folder that someone else prepared.

### Git

* Argument vectors only. User values go after `--` or are validated (no
  leading `-`, no control characters, refnames checked). Pathspecs are
  literal (`GIT_LITERAL_PATHSPECS=1`).
* Read-only calls made while refreshing status disable `core.fsmonitor`,
  external diff drivers and textconv, so a hostile repository's config
  cannot run programs when you merely look at it.
* `GIT_TERMINAL_PROMPT=0` for background calls. Clone, fetch, pull and push
  need confirmation and run in a visible terminal, where your credential
  helper prompts normally. KernelStudio never reads, stores or exports Git
  credentials, and never pushes automatically.

### Coding agents

* Agents run as their native interactive CLIs in a PTY. KernelStudio does
  not parse their output, use private protocols, add permission-bypass
  flags, or read their credential files.
* Installation shows the exact command and needs confirmation.
* Optional Git worktrees isolate concurrent agents' working trees. Nothing
  is merged automatically.

### Models and datasets

* Downloads need confirmation, show size estimates, and are cancellable.
  Gated models give sign-in guidance. Tokens are never displayed:
  `token_status` reports only whether one is configured.
* KernelStudio never executes downloaded model code. The provided inference
  template uses safetensors where available and `trust_remote_code=False`.
* Adapter operations are an allowlist. Unknown operations are refused.

### Workspace export and restore

* Export is manifest-based and reviewed. `workspace.plan` classifies every
  file:
  * **include**: source and small files;
  * **optional**: large files, checkpoints, archives, off by default;
  * **secret**: content matches a credential pattern, off unless you
    acknowledge that exact file;
  * **blocked**: never exported. Covers `.git`, `.ssh`, `.gnupg`, `.aws`,
    `.azure`, `.kaggle`, `.claude`, `.codex`, `.gemini`, `.huggingface`,
    `.docker`, `.kernelstudio`, `.env*` (except `.env.example` and similar),
    keys and key stores, `.netrc`, `.git-credentials`, `.npmrc`, `.pypirc`,
    `.pgpass`, `kaggle.json`, `credentials.json`, `secrets.*`, shell and REPL
    histories, and terminal transcripts;
  * **skip**: caches, virtual environments, `node_modules`, build output.
* The export re-classifies and re-scans every file while writing, so a
  stale or hand-made file list cannot add a blocked file.
* Restore validates the archive before writing anything:
  * only the entries KernelStudio writes: its manifest and files under
    `files/` with relative names, no absolute paths, backslashes or `..`;
  * no symlinks and no duplicate names;
  * entry count (≤ 200,000), declared total size (≤ 50 GiB) and compression
    ratio (≤ 1000:1 for entries over 1 MiB), as zip-bomb limits;
  * free space.

  While extracting, an entry that inflates past its declared size is
  stopped, and every file must match the SHA-256 recorded in the manifest.
  Existing files are never overwritten without confirmation.

**Limitation:** pattern matching cannot prove that arbitrary source files
contain no hard-coded secrets. Review the export list. Rotate any credential
that may have been exported.

## Supply chain

* Rust dependencies are locked (`Cargo.lock`) and checked by `cargo audit`
  (RustSec) and `cargo deny` (licenses, sources, bans) in CI.
* Frontend dependencies are locked (`pnpm-lock.yaml`) and checked with
  `pnpm audit`. Python dependencies are checked with `pip-audit`.
* GitHub Actions are pinned to commit SHAs.
* Releases carry SHA-256 checksums, CycloneDX SBOMs, and GitHub build
  provenance attestations. PyPI publishing uses Trusted Publishing (no
  stored token) behind a protected environment that needs maintainer
  approval.

## Residual risks (accepted)

1. **No sandbox.** Agents and terminal programs have the notebook user's full
   permissions (see above).
2. **Secrets in source files** can be exported if their shape is not
   recognized.
3. **Same-user processes** can talk to the runtime's children, read the
   runtime's memory with ptrace if the platform allows it, or modify the
   workspace. The notebook's own isolation is the boundary.
4. **Browser-side compromise.** Script running in the notebook page (for
   example another widget, or a malicious notebook output you chose to
   trust) can send IDE messages as the active view, and so can do anything
   the IDE can. Jupyter's trust model applies: do not run untrusted notebooks.
5. **Terminal output** is interpreted by xterm.js. Escape sequences can
   change what is displayed, for example to hide text. They cannot run code
   in the page.
6. **Platform transports.** On hosted platforms, messages pass through the
   provider's infrastructure, as all notebook traffic does.
7. **Optional extras require Python 3.11+.** On Python 3.9 and 3.10 the extras install nothing because the available dependency releases have unresolved advisories. The core install was clean in the tested Python 3.9/3.10 resolutions; do not claim those extras are supported there.
8. **Settings come with the workspace folder.** Custom agent commands and
   run options are read from `.kernelstudio/settings.json` at the top of
   the workspace. A repository that is cloned into the workspace is a
   subfolder, and its files are not read as settings. But if the workspace
   folder itself comes from someone else (Jupyter started inside a
   repository that has a `.kernelstudio` folder checked in), their agents
   are listed, marked **custom**, and their run options apply to **Run**.
   The arrow beside **Run** is highlighted for a file that has options, and
   opens them. Running anything in such a folder already runs its author's
   code.

The full audit, with the tests behind each control, is in
[docs/SECURITY_AUDIT.md](docs/SECURITY_AUDIT.md).
