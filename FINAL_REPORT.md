# Final engineering report for KernelStudio

## Release candidate 2, 2026-12-14

**Release held** ([gates](RELEASE_READINESS.md)). rc2 fixes the problems
that local testing of rc1 found. It has been tested only in local
JupyterLab on Linux x86_64, with ipykernel 7.3.0 and 7.4.0. Kaggle and
Colab validation is handed to the maintainer: the wheel is in `dist/`,
and the two quickstart notebooks and
[MANUAL_VALIDATION.md](MANUAL_VALIDATION.md) describe the process.

Fixed:

* **Busy-cell input with ipykernel 7.4.** It could wait for the whole cell
  (about 30 s). Now p95 is 74–91 ms.
  * The cause is ipykernel 7.4's per-widget reply routing combined with
    sends from a background thread
    ([root cause and measurements](docs/IPYKERNEL_LATENCY.md)).
  * The relay now sends in the context of the browser message it
    answers. No ipykernel version is pinned.
* **External kernel restarts.** The IDE no longer shows a terminal as
  connected when it cannot respond. It says *"Notebook kernel restarted.
  Reload the page and relaunch KernelStudio."* and offers a reload.
  * A relaunch before the reload used to leave the widget unreachable
    even after reloading (ipykernel 7.4). Displaying the IDE again now
    re-points the widget at the main shell.
* **Chart axes** print 0, 0.5 and 1.25, not 0.00 and 0.500.
* **Optional extras** need Python 3.11 or newer. Their dependency
  versions for 3.9 and 3.10 had unfixed advisories.
* **Tests:**
  * the adapter tests ran against the source tree when testing a wheel;
  * the reconnection check could sample the terminal mid-redraw.

Added: the Kaggle and Colab quickstart notebooks (16 steps; manual browser
steps marked; sanitized report), browser tests for latency, restarts and
the notebooks' dry run, and `.hushlogin` in the test fixture.

Evidence: [docs/evidence/rc2-2026-12-14](docs/evidence/rc2-2026-12-14/README.md).

## RC1

### Independent audit on 2026-12-13

**Release held.** In local Linux JupyterLab the rebuilt wheel installed without compilers, opened real PTYs, handled an editor conflict, executed a multi-file ML project and played CPU-rendered MuJoCo video. The classifier scored 141/150 before and after restoration. Private Windows Chrome CPU trials found a missing anywidget registration on Kaggle and a delayed reply problem in Colab. Kaggle reproduced the ML score via the backend. A later [stock widget trial](docs/KAGGLE_VALIDATION.md) passed 14 checks including transport and opened a real Bash PTY. The Colab rebuild populated the explorer. Claude Code and Codex only reached first-run screens. No GPU measurement exists.

The [test ledger](docs/evidence/rc1-audit/summary.json) records local checks and two live CPU trials with GPU suites blocked. [Corrections](docs/BUG_FIXES.md) include duplicate terminal paste, unbounded relay memory, incomplete export verification, omitted sdist inputs and false-positive reachability reporting. The initial browser flood failed. A separate external restart timed out. Dependency scans still report optional-package advisories for Python 3.9 and 3.10. The [security audit](docs/SECURITY_AUDIT.md) supersedes the earlier risk acceptance.

Use the [live report](docs/LIVE_VALIDATION_REPORT.md) for artifact hashes, reproduction and blocked user actions, the [compatibility matrix](docs/COMPATIBILITY.md) for the scope of each pass and [benchmarks](docs/BENCHMARKS.md) for local and hosted timing. The remaining [release gates](RELEASE_READINESS.md) include Kaggle typing responsiveness and credential handling and maintainer decisions. Nothing was published, renamed or pushed.

## Historical implementation record

The sections below describe the earlier Phase 2 work. They predate this independent audit and refer to the supplied build.

## Starting point

The Phase 2 brief assumed a Phase 1 repository: FEASIBILITY.md,
PHASE1_REPORT.md, PHASE2_HANDOFF.md, live Kaggle evidence and benchmarks.
The repository was empty. At the maintainer's direction (2026-12-13) the
work started from scratch on this machine, and the Rust toolchain was
installed for the user account. The order of work followed the brief's
rule to resolve Phase 1 first:

1. the framed protocol and the PTY runtime, with fuzzing;
2. the notebook transport and the provider layer for Kaggle, Colab and
   Jupyter, with capability gating;
3. only then, the Phase 2 product features.

The architecture update (Kaggle, Colab and Jupyter from the start, one
runtime, one frontend) is built in. Its live validation is the open item.

## What was delivered

| Deliverable | Where |
|---|---|
| Rust source: protocol crate and runtime (terminals, files, Git, processes, resources, jobs, experiments, workspace, agents, templates, settings) | `crates/` |
| Python integration: launch, relay widget, providers, adapters (Hugging Face, Kaggle, data), `Experiment` API, feasibility checks, CLI | `python/kernelstudio/` |
| Production frontend: React, TypeScript, CodeMirror 6, xterm.js, Zustand, Vite | `frontend/`, built into the wheel |
| Precompiled runtime, wheel, sdist, checksums, SBOM | `dist/` (local build, not published) |
| Demonstration and feasibility notebooks | `notebooks/`, generated by `scripts/make_notebooks.py` |
| Automated tests | Rust unit, integration and fuzz tests; Python tests; vitest; browser e2e (`e2e/`); install smoke test |
| Benchmarks | `bench/`, results in `bench/results/`, report in `docs/PERFORMANCE.md` |
| Security audit | `SECURITY.md` (threat model, controls, residual risks), `docs/SECURITY_AUDIT.md` |
| Documentation | README, QUICKSTART, ARCHITECTURE, SECURITY, PRIVACY, CONTRIBUTING, CHANGELOG, ROADMAP, COMPATIBILITY, TROUBLESHOOTING, `docs/` |
| Launch materials (drafts) | `docs/launch/`, `docs/index.html`, `docs/PYPI_README.md` |
| CI and release workflows | `.github/workflows/` (linted, never run on GitHub) |

## Key decisions

* **Transport.** A widget comm (anywidget) carries length-prefixed
  frames between the frontend and the kernel. The kernel relays them over
  stdin/stdout to the runtime. It works wherever widgets work and opens
  nothing new. Python is required because the browser can only talk to
  the kernel.
* **Git through the CLI**, not gix (cannot push) or git2 (adds libgit2 and
  OpenSSL). The CLI keeps the user's credential helpers, SSH configuration
  and hooks. Remote operations run visibly in a terminal after
  confirmation.
* **Agents as their own CLIs.** KernelStudio launches them in PTYs, never
  parses their output, adds no bypass flags and reads no credentials.
  Optional Git worktrees keep concurrent agents apart. Nothing is merged or
  pushed automatically.
* **Experiments in SQLite** (WAL), written directly by any process through
  a versioned schema. There is no endpoint.
* **Colab reduced mode.** Terminal and agents are off unless the user
  confirms permission and a positive compute-unit balance, following Colab's restrictions on free runtimes.
* **No OS sandbox.** It is not implemented, and the docs say so wherever
  security is discussed.

## Verification

These historical results refer to the supplied artifacts.

| Check | Result |
|---|---|
| Rust: 76 tests (unit, integration, protocol fuzz), clippy `-D warnings`, rustfmt, rustdoc `-D warnings`, MSRV 1.91 | pass |
| Frontend: 12 vitest tests, `tsc` | pass |
| Python: 25 tests against the installed wheel (1 skipped without pyarrow; it passes in the source environment with pyarrow 25). The full suite was also run 25 times in a row under build load with no failures | pass |
| Install without a compiler: python:3.9-slim-bookworm, python:3.12-slim-bookworm, ubuntu:22.04, python:3.9-slim-bullseye without git | 4/4 |
| Browser e2e in JupyterLab 4.6.7 with agents | 3 runs × 28/28 on an otherwise idle machine, no console errors (`docs/evidence/jupyterlab-2026-12-13.json`) |
| Dark theme follows JupyterLab Dark (`e2e/dark.mjs`) | pass (`18-dark-theme.png`) |
| Live Git clone and pull (HTTPS) and push (local bare remote) | pass (`docs/evidence/git-remote-2026-12-13.json`) |
| Live Hugging Face model and dataset managers (public Hub, no token) | pass (`docs/evidence/huggingface-2026-12-13.json`) |
| Notebooks executed with nbclient: `kaggle_demo`, `feasibility_jupyter`, `mujoco_demo` (EGL and fallback), `gpu_demo` (no-GPU path) | pass |
| cargo audit, cargo deny, pnpm audit, pip-audit | Superseded by the independent dependency audit above |
| License inventory, version consistency, size budgets | pass |

### Bugs found and fixed during final validation

| Bug | Fix |
|---|---|
| A cancelled download job's process showed no exit code and no signal, so the Processes view would read "exited with null" | Job processes now record the signal, worded as terminals word it. Regression test `cancelled_job_reports_the_signal_that_stopped_it` fails without the fix |
| CI's install test used `pip --root-user-action`, which pip 22.0 on ubuntu:22.04 rejects | Uses the `PIP_ROOT_USER_ACTION` environment variable |
| e2e screenshots showed the full workspace path in the shell prompt | The prompt shows only the folder name |
| Writing to an `Experiment` after `finish()` failed with an opaque SQLite error | Raises a clear `RuntimeError` |
| `MUJOCO_GL=osmesa` without OSMesa made `import mujoco` fail in the demo | The renderer is probed in a subprocess, with a matplotlib fallback |
| `deny_unknown_fields` was missing on several parameter structs, so a misspelled `confirm` was ignored | Added everywhere; tested (see `docs/SECURITY_AUDIT.md`) |
| MSRV claimed as 1.85; dependencies need 1.91 | Corrected and checked with `cargo +1.91 check` |
| Opening the Templates view crashed the whole IDE (`requires` is a string, the view called `.join` on it). Settings had the same latent bug with the provider's transports | Both render the runtime's actual data. A new e2e check opens all 11 views and fails on page errors or raw objects; it reproduced the crash before the fix |
| The export review showed "Skipped folders: [object Object]" | Shows each skipped folder by name, with the reason on hover |
| Any rendering error blanked the entire IDE | Each region (sidebar view, editor, terminal panel, agents panel) has an error boundary that shows the error with a Retry button. vitest covers it |
| Hugging Face licenses given as a list were passed through as a list, which the UI shows as text | The adapter always returns text. Test `test_license_is_always_text` |
| Experiment writers started at the same moment could fail with "database is locked" while switching a new database to WAL (2 failures in 25 loaded suite runs; reproduced 97 times in 150 rounds of 8 processes) | `connect()` retries the switch within its 30 s budget. Regression test `test_processes_opening_a_new_database_together` fails without the fix |
| The feasibility terminal check could read its output before the shell wrote the second line and report `pty: false` | It waits for both lines |
| An earlier e2e batch had one run fail with "JupyterLab never reported the kernel as Idle" | Not a product bug: the machine was running a Docker build, the SBOM build and cargo at the same time. The final batch ran on an idle machine. Noted in the evidence file |

## What is not done

| Item | Status | Why |
|---|---|---|
| Live validation on Kaggle and Colab | BLOCKED | No sessions available. The feasibility notebooks are ready |
| Kaggle model and dataset API | BLOCKED | Needs Kaggle credentials. The maintainer's were not used |
| GPU metrics and GPU demo | BLOCKED | No GPU |
| aarch64 wheels | UNTESTED | Configured in CI, not built locally |
| CI, release workflow, Trusted Publishing, provenance | UNTESTED | Need the GitHub repository and PyPI setup |
| Gemini CLI, OpenCode, Aider; agent installation | UNTESTED | Not installed here. Installing would change the machine |
| Signed-in agent sessions | UNTESTED | Tests use empty configuration directories by design |
| Language-server support | FAILED (not implemented) | Deferred until the core editor is stable, as the brief allows |
| OS sandbox | Not implemented | Documented residual risk |
| Reproducible wheels | UNTESTED | Not verified bit for bit |
| Independent security review | UNTESTED | Self-audit only |

## Risks for the maintainer

1. **The name.** "Kernel Studio" is an existing company (kernelstudio.com,
   GitHub organization `kernelstudio`, active since 2015, in AI tooling).
   Package names were free on 2026-12-13, but a launch under this name
   carries trademark risk.
2. **Hosted-platform behavior is unknown.** Kaggle's and Colab's widget
   managers, proxies and process limits decide whether the product works
   there at all. The provider layer degrades with explanations, but the
   value of the product depends on these two platforms.
3. **Agents and terminals have the notebook user's full permissions.**
   This is inherent and documented. Users who connect coding agents should
   understand it.

## Reproducing

```bash
cargo test --workspace --locked
(cd frontend && pnpm install --frozen-lockfile && pnpm test && pnpm run build)
maturin build --release --locked --compatibility manylinux2014   # or the container in docs/RELEASING.md
pip install dist/*.whl && KERNELSTUDIO_TEST_INSTALLED=1 pytest python/tests
scripts/e2e-workspace.sh /tmp/ks-e2e   # then see docs/DEVELOPMENT.md for the browser suite
python scripts/live_git.py             # network: clones a public GitHub repository
python scripts/live_hub.py             # network: public Hugging Face Hub, no token
```
