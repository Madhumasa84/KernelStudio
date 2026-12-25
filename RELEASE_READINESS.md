# KernelStudio release readiness

## Reassessment on 2026-12-24

**NOT READY FOR A BROAD RELEASE**

Kaggle CPU and Colab CPU remain in scope, with Colab support limited to the
validated reduced mode. The December 14 live reports are tied to the rc2 wheel
and do not qualify a later artifact. The release workflow now requires new
reports for the exact x86_64 wheel before PyPI upload.

| Gate | Current status | Exit condition |
|---|---|---|
| Main CI | PASSED on `81d3193` | 11 hosted jobs passed, including x86_64/aarch64 wheels and compiler-free install checks. The new gate code still needs its own CI run. |
| JupyterLab 4.6.7, Linux x86_64 | PASSED locally | Existing browser and interactive suites pass. |
| JupyterLab 4.7.0 | FIXED IN SOURCE, NOT YET RELEASE-VALIDATED | The rc2 wheel delayed terminal input by about 30 seconds: 4.7.0 no longer sends widget messages to a kernel subshell by default. The IDE now requests a subshell for its own widget, and local browser checks pass with ipykernel 7.3.0 and 7.4.0 ([results](docs/COMPATIBILITY.md)). Keep 4.7.0 out of the supported baseline until a CI-built wheel passes `e2e/responsiveness.mjs`, `jupyter.mjs` and `restart.mjs` on it. |
| Kaggle CPU terminal | FAILED on rc2 | 569.4 ms probe p95; 8.81 s idle echo; 35.15 s during a busy cell; manual fast-typing/echo checks failed. A fresh exact-wheel report must meet the new gate. |
| Colab CPU reduced mode | PASSED on rc2 | 415 ms probe p95; terminal and agents are disabled. A fresh exact-wheel report is required for each release. |
| Hosted release publication | GATED, not yet exercised | Upload both sanitized quickstart reports to the draft release. The PyPI job checks wheel version/hash, live-session verdict, latency, and platform mode before publishing. |
| Security boundary | DOCUMENTED LIMIT | No OS sandbox; terminal and agent processes inherit notebook-user permissions. Kaggle synchronized widget state is not confidential; keep credentials and sensitive data out. |
| Publishing setup | MAINTAINER CHECK REQUIRED | Verify PyPI Trusted Publishing and that the `pypi` environment requires maintainer approval. |

### Changes in source on 2026-12-25

The verdict above stands. None of the following is in a released wheel.
The first six rows are in pull request #5 (commit `c163e40`, not merged),
whose CI run on GitHub passed all 17 jobs: Rust, frontend, licenses, both
wheels, Python tests, the install checks and six browser jobs of six to
eight minutes each. The last five rows are in the working tree only and
have not run on GitHub. The preview workflow has not been run.

| Change | Status | Still needed |
|---|---|---|
| Browser tests in CI (`browser-tests`) | PASSED ON GITHUB FOR PULL REQUEST #5 | Seven browser suites against the wheel CI builds: JupyterLab 4.6.7 and 4.7.0, each with ipykernel 7.3.0 and 7.4.0, Jupyter Notebook 7.7.0 and JupyterHub 6.3.0. A CI-built wheel has now passed `responsiveness`, `jupyter` and `restart` on JupyterLab 4.7.0, which is the exit condition of the 4.7.0 gate above; that row is the maintainer's to change once the pull request is merged. The Monday run against the newest releases has not happened yet. |
| Jupyter Notebook 7.7.0; JupyterLab 4.7.0 behind JupyterHub 6.3.0 | PASSED IN CI FOR PULL REQUEST #5 | A hub with containers, single sign-on or a remote proxy, and VS Code, are untested. |
| Idle kernels | FIXED IN SOURCE | Without the fix, a launched IDE keeps a Jupyter server or JupyterHub from culling its idle kernel, also after the page is closed (measured on the source build before the fix; rc2 has the same code). `e2e/idle.mjs` checks the fix. |
| Kaggle terminal | CHANGED IN SOURCE, FASTER ON KAGGLE, GATE STILL FAILED | Replies carry the output that is ready, the kernel wakes the page for late output, and a command line sends a whole line per round trip. On a local model of the link (240 ms each way) a key echoes in about 0.55 s instead of 1.6 s. In one Kaggle CPU session a key took 0.7–0.9 s and a typed command 1.47 s after Enter (rc2: 8.81 s); the probe p95 was 562.2 ms, above the gate's 500 ms, and input still waits for a busy cell ([session](docs/KAGGLE_VALIDATION.md)). The Kaggle gate above stays FAILED until a live report from a candidate wheel passes. |
| `launch(repo=...)` and **Open a GitHub repository** | ADDED, PASSED LOCALLY | `e2e/repository.mjs` against a local Git server. A clone from github.com through the IDE has not been tried. |
| Preview pre-release | ADDED, NOT YET EXERCISED | Starting the `Release` workflow by hand for a branch publishes a GitHub pre-release and never uploads to PyPI ([procedure](docs/RELEASING.md#preview-builds)). No preview has been published. |
| Problems and Format (`code.lint`, `code.format`) | ADDED, PASSED LOCALLY | Python problems from ruff as underlines and in a Problems tab; Format with ruff, black or rustfmt; Format on Save as a setting. Checked with ruff 0.12.10 and 0.17.8, rustfmt 1.11.0 and black 26.12.0. |
| Run options and Run again | ADDED, PASSED LOCALLY | A file's arguments, environment, working folder and interpreter, kept with the settings. |
| Python language servers (`lsp.*`) | ADDED, PASSED LOCALLY, TRIED ON KAGGLE AND COLAB | Completion, type errors, hover and go to definition from an installed basedpyright, pylsp or jedi-language-server. `e2e/lsp.mjs` with basedpyright 1.40.3 on JupyterLab 4.7.0 and 4.6.7, Notebook 7.7.0 and JupyterHub 6.3.0 ([compatibility](docs/COMPATIBILITY.md)); pylsp and jedi-language-server through the runtime's tests only. It worked in one Kaggle CPU session, and on free Colab no server starts, as intended. |
| Replies with a backslash on Kaggle's transport | FIXED IN SOURCE, SEEN WORKING ON KAGGLE | Such a reply could remove the IDE from its cell with "Invalid widget reply": the notebook typeset the label that carries it. Reproduced and fixed over that transport in JupyterLab 4.7.0; `e2e/slowlink.mjs` has a check. |
| The IDE's look in Kaggle's page | FIXED IN SOURCE, NOT YET SEEN ON KAGGLE | Kaggle's rules for buttons and its reset moved the activity bar's icons, added scrollbars and took the weight off headings; the output that holds the IDE was 4 px too wide; the Welcome page labelled session limits "0:", "1:". Reproduced in JupyterLab 4.7.0 with the rules recorded on Kaggle, and fixed there; `e2e/slowlink.mjs` and `e2e/editor.mjs` have checks ([details](docs/KAGGLE_VALIDATION.md)). |
| The IDE's size and look in a laptop window | FIXED IN SOURCE, SEEN IN WINDOWS CHROME | Looked at in Windows Chrome 159 on JupyterLab 4.7.0 (1920x1200 display at 150 % scale, 90 % zoom: the notebook shows 556 px at a time). The 760 px IDE never fitted; it is now as tall as what the notebook shows. Also there: narrow scrollbars, code boxes that keep their frame against JupyterLab's rules for `pre`, tab labels on one line, form fields that keep their width. `e2e/jupyter.mjs` and `e2e/editor.mjs` have checks. Not looked at on Kaggle or Colab, where the page may give no measure of what it shows. |
| Notebook view | ADDED, PASSED LOCALLY | A `.ipynb` file opens read-only with its saved outputs; nothing runs. nbformat 4 only. |

Problems and Format, run options and the notebook view are covered by
`e2e/editor.mjs`, an eighth browser suite. It has passed locally in every environment of the
[compatibility matrix](docs/COMPATIBILITY.md) and has not run on GitHub.
The browser job's steps, with ruff installed and all eight suites, also
passed in a clean `ubuntu:24.04` container with 4 CPUs (JupyterLab 4.7.0,
ipykernel 7.4.0). Language servers came after that, with a ninth suite,
`e2e/lsp.mjs`. On Kaggle and Colab only Problems and language servers have
been tried, in one session each on 2026-12-25.

The latest hosted reports are in [rc2 evidence](docs/evidence/rc2-windows-chrome/README.md).
Their Kaggle result is a known failure, not a release pass. See the
[release procedure](docs/RELEASING.md) and
[manual platform gate](MANUAL_VALIDATION.md).

## 0.1.0-rc.2: decision on 2026-12-14

**NOT READY FOR RELEASE**

Release candidate 2 fixes what local testing of rc1 found:

* terminal input stalling during a busy cell with ipykernel 7.4;
* recovery after a kernel restart made outside the page;
* chart axis numbers;
* optional extras that pulled in dependency versions with security
  advisories.

The rc2 wheel was tested locally in JupyterLab on Linux x86_64 and in
live CPU sessions on Kaggle and Colab using signed-in Windows Chrome
159.0.8154.59. Colab passed in reduced mode. Kaggle passed the automated
quickstart checks and remains blocked on terminal responsiveness.
[Windows Chrome validation log](docs/evidence/rc2-windows-chrome/README.md)

| Gate | rc2 status | Evidence or release condition |
|---|---|---|
| Core local automated checks | PASSED | Rust fmt, clippy and 77 tests. Frontend typecheck, 27 tests and build. Python: 42 tests against the source and against the installed wheel. Wheel, sdist, version, license and size checks |
| Local JupyterLab, ipykernel 7.3.0 and 7.4.0 | PASSED | 28 browser checks, 12 interactive checks, restart, latency, and a dry run of both quickstart notebooks ([matrix](docs/COMPATIBILITY.md)) |
| Terminal input during a busy cell | PASSED locally | p95 under 90 ms on both versions; rc1 could wait about 30 s on 7.4.0 ([root cause](docs/IPYKERNEL_LATENCY.md)). Kaggle: 35.15 s from command submission during a 30 s busy cell to visible output |
| Kernel restart from outside the browser | PASSED locally | An upstream limitation remains: reload the page and relaunch. The IDE now says so instead of showing a dead terminal, and the reload always recovers (`e2e/restart.mjs`) |
| Optional Python dependencies | PASSED | The extras need Python 3.11 or newer. Resolutions for 3.9 to 3.13 audit clean ([audit](docs/SECURITY_AUDIT.md)) |
| Kaggle CPU | FAILED interactive responsiveness | All automated quickstart checks passed. Idle terminal response took 8.81 s. Three manual observations remain open. [Kaggle report](docs/evidence/rc2-windows-chrome/kernelstudio-quickstart-kaggle.json) |
| Colab CPU | PASSED in free-tier reduced mode | The report records “observed working in this session” with no failed automated checks. Full mode remains unverified. [Colab report](docs/evidence/rc2-windows-chrome/kernelstudio-quickstart-colab.json) |
| Claude Code and Codex | BLOCKED | Quickstart Steps 10 and 11, signed in through the official flows, in a runtime where agents are permitted |
| GPU dashboard | BLOCKED | No accelerator session ([procedure](docs/LIVE_VALIDATION_REPORT.md#gpu-check)) |
| ARM64 and hosted CI | UNTESTED | The workflows have never run on GitHub |
| Maintainer decisions | OPEN | Kernel Studio name conflict, `OWNER` placeholders, publishing setup. Whether to report the ipykernel 7.4 routing issue upstream ([draft](docs/IPYKERNEL_LATENCY.md#upstream-report-draft-not-filed)) |

Evidence: [docs/evidence/rc2-2026-12-14](docs/evidence/rc2-2026-12-14/README.md)
and the [rc1 retest](docs/evidence/rc1-retest-2026-12-14/README.md).

## 0.1.0-rc.1: decision on 2026-12-13

**NOT READY FOR RELEASE**

Kaggle CPU installation succeeded. The stock widget fallback rendered the GUI and passed 14 checks. Rapid terminal input delayed display. The [independent validation report](docs/LIVE_VALIDATION_REPORT.md) supersedes earlier RC1 totals and release conclusions. Only local Linux JupyterLab passed full interactive testing. The [audited hashes](docs/evidence/kaggle-adapter/SHA256SUMS) identify the updated wheel, source archive and SBOM. The hosted notebooks and Kaggle wheel input are private. Nothing was published.

| Gate | Status | Evidence or release condition |
|---|---|---|
| Core local automated checks | PASSED | [176 local checks and groups](docs/evidence/rc1-audit/summary.json), including four compiler-free installs and two browser suites |
| Kaggle | FAILED | [Rapid input stalled visible output](docs/KAGGLE_VALIDATION.md). Require responsive typing and review widget state before handling secrets |
| Colab | BLOCKED | [Reduced mode tested](docs/COLAB_VALIDATION.md). Full mode eligibility and live terminal remain unresolved |
| Claude Code and Codex | BLOCKED | [Official sign-in and both tasks](docs/AGENT_VALIDATION.md) on allowed hosted runtimes |
| GPU dashboard | BLOCKED | [Per-device telemetry comparison](docs/LIVE_VALIDATION_REPORT.md#gpu-check) |
| Public model and dataset access | PASSED | [Anonymous Hub calls](docs/evidence/rc1-audit/hub.json) through local Studio |
| Project, notebooks, PTY and restore | PASSED | [Local CPU workflow](docs/WORKFLOW_VALIDATION.md) and [JupyterLab](docs/JUPYTER_VALIDATION.md) |
| Kernel restart from outside the browser | FAILED | [External restart timeout](docs/evidence/rc1-audit/api-restart.json). Lab's Kernel menu succeeded |
| Optional Python dependencies | FAILED | [3.9 and 3.10 findings](docs/SECURITY_AUDIT.md) need a support decision and follow-up audit |
| ARM64 and hosted CI | UNTESTED | [Local workflow lint](docs/evidence/rc1-audit/ci.log) cannot establish successful hosted jobs |

Review the [full five-environment matrix](docs/COMPATIBILITY.md) before making platform claims. Also resolve the reported Kernel Studio naming conflict, replace OWNER placeholders and verify publishing configuration with maintainer approval. The existing name is unchanged. The distribution remains local and unpublished.

## Historical Phase 2 inventory

The following records the earlier implementation team's feature inventory for the supplied artifact. Its test counts, status descriptions and scope are historical. Use the matrix above for the current release decision.

### §1 Review Phase 1

| Requirement | Status | Notes |
|---|---|---|
| Inspect Phase 1 repository, FEASIBILITY.md, PHASE1_REPORT.md, PHASE2_HANDOFF.md, live Kaggle evidence | BLOCKED | The repository was empty: no Phase 1 code, reports or evidence existed. At the maintainer's direction the foundation was built here first |
| Resolve failed or untested Phase 1 requirements before expanding | PASSED (partly) | Protocol, PTY runtime, transport and providers were built and tested first. Live Kaggle feasibility, the core Phase 1 question, is still BLOCKED |
| Preserve protocol compatibility or version breaking changes | PASSED | `PROTOCOL_VERSION` 1, checked in the hello/welcome handshake (`docs/PROTOCOL.md`) |

### §2 Architecture and multi-platform update

| Requirement | Status | Notes |
|---|---|---|
| React/TS → notebook transport → thin Python → framed IPC → Rust runtime | PASSED | `ARCHITECTURE.md` |
| Shared Rust runtime and single frontend; only transport and provider vary | PASSED | One binary and one bundle. `NotebookProvider` in `python/kernelstudio/providers/` |
| Provider interface: detection, workspaces, transports, frontend init, resources, lifecycle, persistence, restrictions, diagnostics | PASSED | Unit-tested per provider. Diagnostics through `kernelstudio doctor` |
| Capability-based feature gating with explanations | PASSED | Enforced by the runtime, not only hidden in the UI (`disabled_features_are_refused_with_reason`) |
| Compliant reduced mode | PASSED (by design) / BLOCKED (live) | Colab free runtimes: terminal and agents off unless the user confirms permission and a positive compute-unit balance, following Colab's policy on remote shells. Not seen live |
| Separate feasibility notebooks for Kaggle, Colab, Jupyter | PASSED | `notebooks/feasibility_*.ipynb`, backed by `kernelstudio.feasibility` |
| Independent validation per platform | PASSED (Jupyter) / BLOCKED (Kaggle, Colab) | |
| Colab investigation (anywidget, custom widget manager, `register_callback`, Drive) | PASSED (research) / BLOCKED (live) | `COMPATIBILITY.md`. Drive mount is user-initiated through `kernelstudio.colab_mount_drive()` |

### §3–4 Product features and interface

| Requirement | Status | Notes |
|---|---|---|
| Terminal, editor, explorer, agent manager, Git, processes, resources, models, datasets, experiments, media viewer, export/restore, templates, settings, providers | PASSED | Each has a view. See the sections below for verification depth |
| Core IDE without a GPU | PASSED | |
| Activity bar, explorer, editor, bottom panel, agent sidebar, status bar | PASSED | Screenshots in `docs/screenshots/jupyterlab/` |
| React, TypeScript, CodeMirror 6, xterm.js, Zustand, Vite | PASSED | |
| Dark and light themes, resizable and collapsible panels, tabs, shortcuts, command palette | PASSED | e2e checks the command palette. `e2e/dark.mjs` checks that the IDE follows JupyterLab Dark (`18-dark-theme.png`) |
| Accessible controls | PASSED (partly) | Labelled controls, focus rings, keyboard navigation. No screen-reader audit |
| Responsive layout, expanded mode, loading/error states, connection indicators | PASSED | |
| Low-end performance | PASSED (budgets) | Bundle and memory budgets are enforced. Not measured on a low-end machine |

### §5 Filesystem service

| Requirement | Status | Notes |
|---|---|---|
| List, create, rename, copy, move, delete with confirmation, search, upload, download, metadata | PASSED | Rust service tests; e2e |
| Read-only dataset roots | PASSED (simulated) / BLOCKED (live `/kaggle/input`) | `read_only_root_refuses_writes`; feasibility check |
| Pagination, chunked transfers, change notifications (notify + bounded polling) | PASSED | |
| Canonical roots; traversal, symlink escape and race protection | PASSED | `openat` walk with `O_NOFOLLOW`; race test `swapped_directory_cannot_redirect` |
| Revision-aware atomic writes; no silent overwrite of agent changes | PASSED | e2e conflict and reload checks |

### §6 Code editor

| Requirement | Status | Notes |
|---|---|---|
| Python, Rust, C++, JS, TS, Bash, JSON, YAML, TOML, Markdown, plain text | PASSED | `frontend/src/lib/editor.ts` |
| Highlighting, tabs, line numbers, folding, search/replace, brackets, undo/redo | PASSED | CodeMirror 6 extensions |
| Autosave, unsaved indicators, run file, run selection | PASSED | e2e run file; run selection for Python, shell and JS |
| Conflict detection, side-by-side diff, Git diff | PASSED | e2e |
| Optional language servers | **FAILED (not implemented)** | Deferred: the spec makes it conditional on a stable core editor. `ROADMAP.md` |

### §7 Terminal

| Requirement | Status | Notes |
|---|---|---|
| Multiple, split and named sessions; lifecycle; search; fonts; ANSI; copy/paste; resize; status; Ctrl+C/D | PASSED | |
| Reconnection | PASSED | e2e "Reconnecting from a new tab restores terminals and scrollback" |
| Bounded scrollback, backpressure, no starvation | PASSED | 2 MiB ring, 1 MiB credit window; four concurrent floods: interactive echo p90 65 ms |
| Full-screen applications | PASSED | vim and htop tests (alternate screen) |

### §8 Agent manager

| Requirement | Status | Notes |
|---|---|---|
| Claude Code, Codex CLI, Gemini CLI, OpenCode, Aider, user-configured | First-run screen only (Claude Code, Codex) / UNTESTED (Gemini, OpenCode, Aider) | The three were not installed here. Their definitions are tested for detection and argv safety only |
| Discovery, version detection, auth guidance, launch, sessions, stop/restart, workspace selection, per-agent terminals, lifecycle events | PASSED | e2e and feasibility checks |
| Approved installation | UNTESTED | `agents.install` requires confirmation (tested). Real installs were not run, to avoid changing the machine |
| Concurrent sessions; optional worktree per agent; no automatic merge | PASSED | Agents benchmark ran Claude Code and Codex at once; worktree tests |
| No unstable protocols; agent-native security preserved | PASSED (code review) | No output parsing, no bypass flags, no credential files read |

### §9 Git

| Requirement | Status | Notes |
|---|---|---|
| gix / git2 / CLI evaluation | PASSED | CLI chosen (`ARCHITECTURE.md`, Design decisions) |
| Init, branches, switch, create, status, diff, stage/unstage, commit, worktrees | PASSED | Rust tests; e2e |
| Clone, pull, push | PASSED | Live through the runtime: HTTPS clone and pull of a public GitHub repository, push to a local bare remote. Each is refused without confirmation. `docs/evidence/git-remote-2026-12-13.json`. Pushing to a real hosted remote with credentials was not exercised |
| Confirmation for destructive/remote operations; no injection; no credential export; no automatic push | PASSED | Tests and fuzz probes; export blocks credential files |

### §10 Process management

| Requirement | Status | Notes |
|---|---|---|
| Listing, ownership, CPU/memory, runtime, state, interrupt, terminate, kill after confirmation, exit events, descendant cleanup | PASSED | Rust tests; e2e process manager |
| Only KernelStudio-owned processes controllable | PASSED | `process_signals_only_for_managed_ids_and_kill_needs_confirm` |

### §11 Resource dashboard

| Requirement | Status | Notes |
|---|---|---|
| CPU utilization and allocation, RAM and limits (cgroup-aware), disk, managed processes | PASSED | |
| GPU type, utilization, memory | UNTESTED (BLOCKED: no GPU) | Parser unit-tested; "no GPU" path verified |
| Bounded buffers, subscriptions, modest sampling | PASSED | `resources_snapshot_and_bounded_subscription` |

### §12–13 Models and datasets

| Requirement | Status | Notes |
|---|---|---|
| Hugging Face model search, metadata, license, revisions, progress, disk estimate, cache, cancel, remove, gated guidance | PASSED (public Hub, no token) | Live against the public Hugging Face Hub through the runtime, as the UI calls it: search (also by task), metadata, license, pickle-file warning, confirmed download with progress, cache listing, confirmed removal, gated-model guidance (`gated` error with an accept-terms hint), cancellation (job process stopped, none left). `scripts/live_hub.py`, `docs/evidence/huggingface-2026-12-13.json`. Kaggle models are BLOCKED (no Kaggle session); signed-in gated downloads were not exercised |
| Kaggle models and datasets API | BLOCKED | Needs Kaggle credentials, which this build did not use. Credential-free status is tested (`test_kaggle_status_never_reveals_credentials`) |
| No downloaded code executed; safetensors preferred; `trust_remote_code` off | PASSED | Code review. Downloads skip pickle weights when safetensors exist. KernelStudio never loads models |
| Inference optional and separate | PASSED | No inference in the IDE runtime |
| Previews: CSV, JSONL, Parquet, images, video; schema; stats; samples | PASSED | Rust `data.rs` tests (sampled, never fully loaded); Parquet test; e2e CSV |
| Hugging Face datasets: search, info, preview, download | PASSED (Hugging Face, workspace files) / BLOCKED (Kaggle) | Hugging Face dataset search, info, 100-row preview and confirmed download, live (same evidence file). Workspace CSV preview with schema and statistics in the e2e run; CSV and JSONL previews tested in Rust (`data.rs`, `data_previews_are_sampled_and_confined`), Parquet in Python with pyarrow 25. Attached Kaggle datasets need a Kaggle session |

### §14 Experiment tracking

| Requirement | Status | Notes |
|---|---|---|
| SQLite (rusqlite in the runtime, `sqlite3` in Python) | PASSED | |
| IDs, names, params, metrics, curves, comparisons, artifacts, checkpoints, environment, Git/model/dataset revisions, CSV/JSON export | PASSED | |
| `Experiment(...).log(...).finish()` API | PASSED | |
| Versioned cross-process mechanism, no public endpoint, safe concurrent writers, batched writes | PASSED | Schema `user_version`; WAL; `test_concurrent_writer_processes`; flush every 100 rows or 2 s |

### §15 Visualization

| Requirement | Status | Notes |
|---|---|---|
| Images, video, Matplotlib output (image files), curves, JSON, CSV, Markdown, logs | PASSED | |
| Lazy, size-limited, untrusted rendering | PASSED | DOMPurify for Markdown, blob URLs for media, text elsewhere |
| Optional MuJoCo demo, CPU-only, headless | PASSED (locally) | EGL path and the matplotlib fallback both executed; MuJoCo is not a dependency |

### §16 Workspace persistence

| Requirement | Status | Notes |
|---|---|---|
| `studio.export()` / `studio.restore()` with manifest, review and approval | PASSED | |
| Credentials, keys, agent auth, `.env`, transcripts and Git credentials excluded | PASSED | Tests and e2e |
| Archive traversal, symlink and bomb protection | PASSED | |
| Documented limits (hard-coded secrets; no live GPU memory or process restore) | PASSED | `SECURITY.md`, `QUICKSTART.md` |
| GitHub, Kaggle outputs, Hugging Face Hub and manual download workflows | PASSED (documented) | The Kaggle "Save Version" and Hugging Face upload paths are documented, not exercised |

### §17 Providers

| Requirement | Status | Notes |
|---|---|---|
| Kaggle, Jupyter and Colab adapters reporting transports, widgets, terminal, resources, limits, persistence, incompatibilities | PASSED | |
| No provider advertised without live validation | PASSED | |
| No bypassing platform restrictions | PASSED | No keep-alive, no quota or interface workarounds |

### §18 Performance

| Requirement | Status | Notes |
|---|---|---|
| Startup, wheel size, bundle size, idle and active memory, CPU, terminal latency and throughput, listing, large files, concurrent agents, rendering | PASSED | `docs/PERFORMANCE.md`, budgets enforced in CI |
| Compare against Phase 1 | BLOCKED | There was no Phase 1 implementation. Budgets are set from this build's measurements, and the optimizations made are compared before and after |
| No superiority claims without benchmarks | PASSED | |

### §19 Security audit

| Requirement | Status | Notes |
|---|---|---|
| Every threat listed in §19 | PASSED | `docs/SECURITY_AUDIT.md`, one row per threat |
| cargo audit, cargo deny, Python and frontend audits, property tests, fuzzing | PASSED | |
| Residual risks documented; no sandboxing claims | PASSED | `SECURITY.md`. There is no OS sandbox, and the docs say so |
| Independent review | UNTESTED | This was a self-audit |

### §20 Packaging and release engineering

| Requirement | Status | Notes |
|---|---|---|
| Platform wheel with runtime, Python package, frontend and resources | PASSED (x86_64) / UNTESTED (aarch64) | manylinux2014 x86_64 built in the official maturin container |
| Installation without compilers | PASSED (x86_64) | 4 containers |
| sdist | PASSED | Builds; contains the prebuilt frontend and licenses |
| Semantic versioning; version consistency check | PASSED | `scripts/check_version.py` |
| CI, release workflow, Trusted Publishing, build provenance | UNTESTED | Written and linted with actionlint. Never run on GitHub |
| Locked dependencies | PASSED | `Cargo.lock`, `pnpm-lock.yaml`, `--locked` builds |
| Reproducible builds | UNTESTED | Not verified bit for bit (`docs/RELEASING.md`) |
| Checksums, SBOM | PASSED | `dist/SHA256SUMS`, `dist/kernelstudio-0.1.0rc1.cdx.json`; a runtime SBOM is also embedded in the wheel |
| Name availability | PASSED (checked) | Free on PyPI, npm and crates.io. GitHub organization taken by an unrelated company: see Verdict |
| Apache-2.0 and dependency license compatibility | PASSED | `cargo deny` licenses; `THIRD_PARTY_LICENSES.md` |
| No publishing without approval | PASSED | Nothing published or pushed |

### §21 Documentation

| Document | Status |
|---|---|
| README, QUICKSTART, ARCHITECTURE, SECURITY, PRIVACY, CONTRIBUTING, CHANGELOG, ROADMAP, COMPATIBILITY, TROUBLESHOOTING | PASSED |
| Developer (`docs/DEVELOPMENT.md`), protocol (`docs/PROTOCOL.md`), Python API (`docs/PYTHON_API.md`), releasing (`docs/RELEASING.md`) | PASSED |
| Rust crate documentation (rustdoc) | PASSED (`RUSTDOCFLAGS="-D warnings" cargo doc --workspace --no-deps` clean) |
| Performance report, security audit report | PASSED |
| Real screenshots | PASSED (JupyterLab) / BLOCKED (Kaggle, Colab) |

### §22 Demonstration notebooks

| Requirement | Status | Notes |
|---|---|---|
| Kaggle demo (12 steps) | PASSED (local Jupyter) / BLOCKED (Kaggle) | Executed end to end with nbclient, including launching Claude Code and Codex, Git, a CPU experiment, metrics, resources, export and a clean close |
| Optional GPU demo | UNTESTED (BLOCKED: no GPU) | The no-GPU path runs and reports "No GPU visible" |
| Optional MuJoCo demo | PASSED (local) | |
| Core features without GPU quota | PASSED | |

### §23 Launch materials

| Requirement | Status | Notes |
|---|---|---|
| GitHub presentation, PyPI description, Kaggle post, X post, Show HN, Reddit, landing page, 60-second script, contributor onboarding | PASSED (drafts) | `docs/launch/`, `docs/index.html`, `docs/PYPI_README.md`, `CONTRIBUTING.md`. All are drafts held until Kaggle is validated |
| Actual working screenshots | PASSED (JupyterLab) / BLOCKED (Kaggle) | |
| No "first" claims | PASSED | |
