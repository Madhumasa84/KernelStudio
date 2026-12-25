# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0-rc.2] — unreleased

Stabilization release candidate. Python package version `0.1.0rc2`. IPC
protocol version 1, unchanged.

### Fixed

* **Terminal input stalled during a busy cell in JupyterLab 4.7.**
  JupyterLab 4.7 no longer sends widget messages to a kernel subshell by
  default (*Settings → Kernels → Kernel Comms over subshells* is now
  *Disabled*), so the IDE's messages waited behind the running cell. The IDE
  now asks JupyterLab for a subshell for its own widget before it connects.
  The setting and other widgets are left as they are. In JupyterLab 4.7.0,
  busy-cell input went from a full-cell stall to a p95 of 71–86 ms. See
  `docs/IPYKERNEL_LATENCY.md`.
* **`data.stat` left the workspace.** This runtime method used its path as
  given. With `..`, an absolute path or a symlink, it counted the files and
  bytes of a folder outside the workspace roots (never file contents), and
  with a path such as `/` it walked up to 200,000 entries. It now goes
  through workspace confinement like every other path and answers
  `outside_workspace` or `not_found`. The IDE's frontend does not call this
  method.
* **Folder sizes, search by name and the export review could be led out of
  the workspace.** The runtime checked a folder's path and then walked the
  folder by that path. A program that replaced a folder inside the
  workspace with a symbolic link at that moment sent the walk outside it.
  `data.stat` and `data.sources` then counted files and bytes from outside,
  `fs.search` listed their names, and `workspace.plan` listed their names
  and sizes. File contents were not exposed: content search, the export
  and its secret scan already opened every file through workspace
  confinement. Sizes are now measured through the folder that confinement
  opened, and no link is followed. Search and the export review list an
  entry only when confinement finds it in the workspace at that path.
* **A closed IDE kept its kernel from being culled.** The resource figures
  are sampled every 10 seconds, and every sample went to the browser as
  kernel output, also after the page was closed or hidden. A Jupyter server
  that stops idle kernels (`MappingKernelManager.cull_idle_timeout`) goes
  by the kernel's last output, and so does the activity that a server
  reports to JupyterHub's idle culler, so such a kernel never looked idle.
  With a 40-second cull, the kernel of a plain notebook was stopped 45 s
  after its page closed and a kernel with the IDE not at all;
  now it is stopped after 145 s. Samples travel only while a page is on
  screen or a notebook cell is running, and stop 120 s after the last word
  from a page. A page that is shown again fetches the samples it missed.
  Kaggle and Colab were not affected: there output travels only when the
  page asks for it. Found while validating JupyterHub; `e2e/idle.mjs`
  checks it against what the Jupyter server records (`docs/PROTOCOL.md`).
* **A folder that is a symbolic link could not be opened.** The explorer
  showed a link to a folder inside the workspace as a folder, and opening
  it answered "a folder was expected, but the path is a file". Listing,
  watching, searching, Git and a terminal's starting folder were all
  affected. Such a link is now followed like any other, and only while it
  stays inside its root. The explorer also refreshes a folder opened
  through a link when files change in the folder it points to.
* **The file explorer listed folders without end.** The runtime reported a
  watched folder as changed whenever something read it, and a listing reads
  it. The explorer lists a changed folder again, so with nothing changing,
  the IDE and the runtime exchanged a change event and a listing several
  times a second (32 in 5 s against the runtime alone). Opening a file had
  the same effect. The runtime now reports only what a writer does: entries
  created, removed, renamed, written or given new metadata.
* **Terminal input stalled during a busy cell with ipykernel 7.4.** The
  relay's background thread now sends in the context of the browser
  message it serves. ipykernel 7.4 sends the widget's next browser messages
  to the shell that was current when the widget last sent. From a background
  thread, it fell back to the busy cell's shell, so keystrokes waited for the
  cell. In JupyterLab with ipykernel 7.4.0, busy-cell input went from a
  full-cell stall (about 30 s, in 2 of 3 runs) to a p95 of 74–91 ms. No
  ipykernel version is pinned. See `docs/IPYKERNEL_LATENCY.md`.
* **Kernel restarted outside the page.** The IDE no longer shows a
  connected terminal that cannot respond.
  * The status bar and a banner say when the notebook kernel stops replying.
  * When the kernel refuses the widget's messages as coming from an unknown
    subshell (ipykernel 7.4), the IDE says *"Notebook kernel restarted.
    Reload the page and relaunch KernelStudio."* and offers **Reload page**.
  * Pending requests fail with that message instead of hanging.
  * Reloading and relaunching now always recovers. Before, a relaunch made
    before the reload left the IDE's widget bound to the old page's
    subshell (ipykernel 7.4), so the reloaded page still could not reach
    it. Displaying the IDE again now sends from the launching cell, which
    points the widget back at the kernel's main shell.
* **Chart axes** print numbers consistently: 0, 0.25, 0.5, 1, 1.25 instead of
  0.00 and 0.500. Very small and very large values use exponents.
* **Optional extras on Python 3.9 and 3.10** no longer install dependency
  releases with unfixed security advisories. The `hub`, `kaggle`, `data` and
  `all` extras now need Python 3.11+, and on older Pythons the features say
  why they are unavailable. The core package still supports Python 3.9+.
* The adapter tests ran against the source tree even when testing an
  installed wheel.
* The browser test's reconnection check could sample the terminal while a
  new view was replaying its scrollback, and fail.
* `scripts/make_notebooks.py` generates the committed quickstart notebooks
  again. It still held the agent sign-in and platform-secret steps that the
  hosted release gate took out of the notebooks, so regenerating them would
  have brought those steps back.
* **The IDE raised "Cannot send" after a kernel restart.** When the
  notebook kernel restarts, JupyterLab discards the IDE's widget connection,
  and the next message the IDE sent (a retry, a resource poll, the
  **Restart runtime** button) threw an uncaught error in the page. The IDE
  now treats it as a stopped runtime, fails what was waiting and tells you
  to run `kernelstudio.launch()` again. Found by the new browser tests in
  JupyterLab 4.6.7 (every run) and 4.7.0 (some runs).
* `e2e/restart.mjs` sometimes typed its first keys into a terminal that was
  already open, and then failed (4 of 14 runs in JupyterLab 4.7.0). It now
  waits for the terminal it created.
* The smoke test and the browser tests counted every process whose command
  line mentioned `kernelstudio-runtime`, such as an editor or a shell that
  named the file. They now count only processes whose program is the
  runtime.
* Two of the runtime's terminal flood tests failed on a loaded machine.
  One failed when terminal output paused for 50 ms; it now fails only when
  output stops for 5 seconds. The other assumed that a shell starts
  flooding within 1.5 s (5 failures in 10 runs under heavy CPU load); it
  now waits for the flood itself.

### Added

* `notebooks/kaggle_quickstart.ipynb` and `notebooks/colab_quickstart.ipynb`:
  16-step validation that installs the checksum-pinned wheel, separates
  automated from manual browser checks, and writes a sanitized report.
  `MANUAL_VALIDATION.md` explains how to run them.
* Browser regression tests:
  * `e2e/responsiveness.mjs` measures keystroke latency while idle and during
    a busy cell (p50/p95/p99/max, with thresholds).
  * `e2e/restart.mjs` covers Lab-menu and REST kernel restarts.
  * `e2e/comm_routing_repro.mjs` reproduces the ipykernel 7.4 routing issue
    without KernelStudio.
  * `e2e/quickstart.mjs` runs a quickstart notebook cell by cell in local
    JupyterLab.
* Kaggle sign-in guidance in the provider's restrictions: only sign-ins that
  type no secret into the terminal. Clearer Claude Code sign-in help.
* **Browser tests in CI.** `scripts/e2e-run.sh` runs the `jupyter`,
  `restart`, `responsiveness`, `dark`, `repository`, `slowlink` and `idle` suites against a
  JupyterLab it starts itself. The new `browser-tests` CI job runs it with the built wheel
  for JupyterLab 4.6.7 and 4.7.0, each with ipykernel 7.3.0 and 7.4.0. Every
  Monday, and when started by hand, CI runs it with the newest JupyterLab
  and ipykernel instead. A suite that fails is run once more, and a pass on
  the second attempt is reported with a warning (`docs/DEVELOPMENT.md`).
* **Jupyter Notebook 7 and JupyterHub.** The browser suites also run in
  Jupyter Notebook 7 and in JupyterLab behind a JupyterHub with one local
  user: `E2E_HOST=notebook` or `E2E_HOST=hub` for `scripts/e2e-run.sh`, and
  one CI job each. All seven suites passed locally with Notebook 7.7.0 and
  with JupyterHub 6.3.0. Neither needed a change to the IDE apart from the
  idle-kernel fix above. Hubs with containers or single sign-on are not
  covered (`docs/COMPATIBILITY.md`).
* **Open a repository in one step.** `kernelstudio.launch(repo="owner/name")`
  (or any Git URL), **Open a GitHub repository** on the welcome page and
  the same command in the palette clone a repository after confirmation,
  then open its folder and README and offer to install its
  `requirements.txt`, with uv where the environment has no pip. A folder
  that already exists is shown instead of cloned (`docs/PYTHON_API.md`).
  `e2e/repository.mjs` covers it against a local `git daemon`.
* **Kaggle typing.** Changes to the stock-widget transport that Kaggle
  needs, where every message costs a round trip of the notebook's widget
  link (`docs/PROTOCOL.md`). None of this has run on Kaggle yet; the
  figures are from `e2e/slowlink.mjs`, which delays the kernel connection
  of a local JupyterLab by 240 ms each way.
  * The reply to a frame now carries the output that is ready, and what
    was typed during a round trip goes in one frame. A key echoes in 0.55 s
    instead of 1.6 s, and a typed command shows its output 0.75 s after
    Enter instead of 10.9 s.
  * The kernel wakes the page when output arrives, so output no longer
    waits for the next key press or poll (0.8 s after it was printed). An
    idle page still sends nothing.
  * A **command line** under the terminal: type a command locally and send
    it with Enter (output 0.55 s later). Up and Down recall earlier lines,
    Ctrl+C on an empty line interrupts. It is on by default on Kaggle, and
    available everywhere from the terminal panel and the command palette.
  * `studio.frontend_status()["transport"]` and the quickstart report
    (steps 6 and 8b) say where a frame's time goes: waiting in the
    browser, the widget link, or Python.
* **Preview builds.** The `Release` workflow can now be started by hand for
  a branch. It runs the full CI for that commit and publishes the wheels,
  the source distribution, SBOMs, `SHA256SUMS` and attestations as a GitHub
  pre-release tagged `preview-<version>-<commit>`, with the install command
  in its notes. A preview is never uploaded to PyPI
  (`docs/RELEASING.md`).

### Changed

* Pull-based hosted transports batch rapid terminal input and poll for replies
  more frequently. Live Kaggle/Colab latency remains a release gate.
* PyPI publication requires sanitized live Kaggle and Colab reports matching
  the exact wheel queued for upload.
* Hosted quickstarts keep authenticated agent flows disabled; Kaggle validation
  does not accept credentials or sensitive data.
* The welcome view now leads with project, file and terminal actions and disables
  coding-agent controls when a notebook provider does not allow them.
* The install guides distinguish the future one-command PyPI install from
  maintainer-only candidate-wheel validation and source builds.
* Notebook cell ids are now stable between regenerations.
* The browser test fixture's home has `.hushlogin`, so terminal screenshots
  show no login notice with the fixture path.

## [0.1.0-rc.1] — unreleased

First release candidate. Python package version `0.1.0rc1`. IPC protocol
version 1.

### Added

* **Runtime:**
  * Rust runtime (`kernelstudio-runtime`) started by the kernel, speaking a
    length-prefixed JSON+binary protocol over stdin/stdout. It stops with
    the kernel.
  * Request limits, cancellation, and a supervisor that cleans up every
    process it started.
* **Providers:** Kaggle, Google Colab and standard Jupyter, with capability
  reports and feature gating with explanations. Colab runs in reduced mode
  (no terminal or agents) on free runtimes.
* **Notebook UI:** anywidget-based, one active view per session with
  takeover, reconnect with terminal replay, batched binary transport.
* **Terminals:**
  * Real PTYs: multiple terminals, split view, search, resize, reconnect.
  * Flow control with acknowledgements, a bounded 2 MiB replay buffer,
    fair scheduling between noisy terminals, and resync after overload.
* **Editor:**
  * CodeMirror 6: Python, Rust, C++, JavaScript, TypeScript, Bash, JSON,
    YAML, TOML, Markdown and plain text. Tabs, search and replace, folding,
    autosave.
  * Run file or selection.
  * Revision-checked atomic saves with conflict detection, side-by-side
    diffs, Git diffs.
* **Files:**
  * Confined to workspace roots, with read-only roots
    (`/kaggle/input`).
  * Paginated listing, search, upload and download in chunks, copy, move,
    rename, delete with confirmation.
  * inotify watching with a polling fallback.
* **Coding agents:**
  * Detection, version check and confirmed installation of Claude Code,
    Codex CLI, Gemini CLI, OpenCode and Aider, plus user-defined agents.
  * Native interactive sessions, stop and restart, optional Git worktree
    per agent.
* **Git:** status, diff, stage, unstage, discard (confirmed), commit,
  branches, worktrees, and clone, fetch, pull and push in visible terminals
  after confirmation. Uses the Git CLI with hardened arguments.
* **Processes and resources:** managed process list with CPU, memory and
  runtime, plus interrupt, terminate and confirmed kill. Live CPU, memory,
  GPU and disk with cgroup awareness and bounded history.
* **Models and datasets:** Hugging Face and Kaggle search, metadata,
  licenses, revisions, downloads with progress and disk estimates, cache
  removal. Sampled previews of CSV, JSONL, Parquet, images and video.
  `trust_remote_code` is never set, and no downloaded code runs.
* **Experiments:** `kernelstudio.Experiment` writes to SQLite (WAL,
  batched writes, multi-process safe). Curves, comparisons, CSV/JSON
  export.
* **Workspace export and restore:** manifest-based with SHA-256 per file,
  credential exclusion, secret scanning, a review step, and validated
  restore (traversal, links, size and ratio limits).
* Templates, settings, dark and light themes, command palette, keyboard
  shortcuts, expanded mode.
* **Release engineering:**
  * CI covering formatting, lints, tests, the fuzz test, audits and
    licenses.
  * manylinux2014 x86_64 and aarch64 wheels, an install test without
    compilers, SBOMs, checksums and provenance.
  * Release workflow with Trusted Publishing behind a manual approval.

### Validation status

Validated end to end in JupyterLab 4.6 (28 checks, plus a dark-theme
check). The 2026-12-14 Kaggle CPU report records delayed terminal echo and a
failed responsiveness check; Colab CPU passed in reduced mode. CI now builds
and smoke-installs aarch64 wheels, but no aarch64 notebook runtime was tested.
See COMPATIBILITY.md and RELEASE_READINESS.md.

[0.1.0-rc.1]: https://github.com/Madhumasa84/KernelStudio/releases/tag/v0.1.0-rc.1
