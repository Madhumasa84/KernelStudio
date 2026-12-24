# Changelog

All notable changes are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [0.1.0-rc.2] — unreleased

Stabilization release candidate. Python package version `0.1.0rc2`. IPC
protocol version 1, unchanged.

### Fixed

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
