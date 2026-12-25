# Compatibility matrix

## Python language servers (2026-12-25)

Completion, type errors, hover and go to definition are covered by
`e2e/lsp.mjs` (24 checks) with basedpyright 1.40.3 and ruff 0.17.8. A wheel
built from source passed it in every environment below, on the same Linux
x86_64 host as the other results on this page, with Python 3.12.13. No
released wheel contains the feature, and the suite has not run on GitHub.
On Kaggle and Colab the suite was not run; what was checked there is below.

| Environment | `e2e/lsp.mjs` | Other suites with this wheel |
|---|---|---|
| JupyterLab 4.7.0, ipykernel 7.4.0 | PASSED | PASSED, all eight |
| JupyterLab 4.6.7, ipykernel 7.3.0 | PASSED | `slowlink` only, PASSED |
| Jupyter Notebook 7.7.0, ipykernel 7.4.0 | PASSED | `slowlink` only, PASSED |
| JupyterLab 4.7.0 behind JupyterHub 6.3.0 | PASSED | `slowlink` only, PASSED |

* **Kaggle, CPU session.** Completion with Ctrl+Space, type errors, hover, F12
  and Ctrl+click worked with basedpyright 1.40.3 in one session
  ([details](KAGGLE_VALIDATION.md#source-build-on-a-cpu-session-2026-12-25)).
  This does not change Kaggle's failed release gate.
* **Colab, free CPU session.** The terminal is off there, so no language
  server starts. That was confirmed
  ([details](COLAB_VALIDATION.md#source-build-on-a-free-cpu-session-2026-12-25)).
* **Other servers.** python-lsp-server 1.15.0, with and without pyflakes, and
  jedi-language-server 0.47.0 were run through the runtime's tests
  (`tests/lsp.rs`): completion with documentation, hover, definitions, and
  what each reports as a problem. They have not been used in a browser.
* **Kaggle's transport.** The suite was also run once over the stock-widget
  transport with 240 ms of delay each way, on JupyterLab 4.7.0, with longer
  waits and completion asked for with Ctrl+Space: 24 of 24. That is a local
  model of the link. It found the reply that closed the IDE
  ([changelog](../CHANGELOG.md)).
* **JupyterLab's own language servers** are turned off in the suites. JupyterLab
  starts a server that it finds in its own environment, for notebooks, and
  shows its messages over the page
  ([troubleshooting](../TROUBLESHOOTING.md)).

## Code tools, run options and the notebook view (2026-12-25)

Problems and Format, a file's run options and the read-only notebook view
are covered by `e2e/editor.mjs` (35 checks). A wheel built from source
passed it, together with the seven earlier suites, in every environment
below, on the same Linux x86_64 host as the other results on this page.
No released wheel contains these features, and the suite has not run on
GitHub. On Kaggle and Colab only the Problems list was seen working, with
ruff 0.17.8 on Kaggle; Format, run options and the notebook view have not
been tried there.

| Environment | ruff | `e2e/editor.mjs` | All eight suites |
|---|---|---|---|
| JupyterLab 4.7.0, ipykernel 7.4.0, Python 3.12.13 | 0.12.10 | PASSED | PASSED, 95 checks |
| JupyterLab 4.7.0, ipykernel 7.3.0, Python 3.12.13 | 0.17.8 | PASSED | PASSED |
| JupyterLab 4.6.7, ipykernel 7.4.0, Python 3.12.13 | 0.17.8 | PASSED | PASSED |
| JupyterLab 4.6.7, ipykernel 7.3.0, Python 3.12.13 | 0.17.8 | PASSED | PASSED |
| JupyterLab 4.6.3, ipykernel 7.3.0, Python 3.10.16 | 0.17.8 | PASSED | PASSED |
| Jupyter Notebook 7.7.0, ipykernel 7.4.0 | 0.17.8 | PASSED | PASSED |
| JupyterLab 4.7.0 behind JupyterHub 6.3.0 | 0.17.8 | PASSED | PASSED |
| Kaggle-like kernel: ipykernel 6.17.1, the stock-widget transport | 0.17.8 | PASSED | `slowlink`, `idle` and `editor` only |

* **Retries.** Three of the 59 suite runs passed on their second attempt.
  Two were the kernel start problem that is outside this project
  ([browser tests](DEVELOPMENT.md#browser-end-to-end-tests)). One was a
  race in the new suite itself: it read the tab's "unsaved" mark at the
  instant the file reached the disk. The check now waits for the mark.
* **Linter versions.** ruff 0.17.8 reports more rules by default than
  0.12.10 (unsorted imports, for one). The IDE shows what the installed
  ruff reports under the project's configuration; the suite names its
  rules in a `ruff.toml` so that it tests the IDE and not the defaults.
* **Formatters.** `code.format` was run against ruff 0.12.10 and 0.17.8,
  rustfmt 1.11.0 and black 26.12.0 (black through the runtime's tests, in
  an environment without ruff).
* **Kaggle-like kernel.** It is a local stand-in: an old ipykernel without
  subshells, with the transport Kaggle needs. It shows that the three
  features work over that transport, not that they work on Kaggle.

## Jupyter Notebook 7 and JupyterHub (2026-12-25)

A wheel built from source passed the browser suites in Jupyter Notebook 7
and in JupyterLab behind JupyterHub, on the same Linux x86_64 host as the
JupyterLab results below (headless Chromium driven by Playwright, Python
3.12.13, jupyter_server 2.21.3, ipykernel 7.4.0, ipywidgets 8.1.9,
jupyterlab_widgets 3.0.17, anywidget 0.11.0). No released wheel contains
these changes, so neither is part of the validated baseline yet.

| Suite | Jupyter Notebook 7.7.0 | JupyterLab 4.7.0 behind JupyterHub 6.3.0 |
|---|---|---|
| `e2e/jupyter.mjs`: 26 checks, coding agents not started | PASSED | PASSED |
| `e2e/restart.mjs`: Kernel menu and REST restarts | PASSED | PASSED |
| `e2e/responsiveness.mjs`: idle p95 / busy-cell p95, limits 200 / 500 ms | PASSED, 65 / 65 ms | PASSED, 67 / 66 ms |
| `e2e/dark.mjs` | PASSED | PASSED |
| `e2e/repository.mjs`: 15 checks | PASSED | PASSED |
| `e2e/slowlink.mjs`: 11 checks, Kaggle's transport over a delayed link | PASSED | PASSED |
| `e2e/idle.mjs`: 8 checks, an idle IDE leaves its kernel idle | PASSED | PASSED |

`E2E_HOST=notebook` or `E2E_HOST=hub` selects them for
`scripts/e2e-run.sh`, and CI has a job for each
([how to run them](DEVELOPMENT.md#browser-end-to-end-tests)).

**Notebook 7.** The notebook page was opened at `/notebooks/demo.ipynb`.
Terminal input stayed responsive during a 30-second busy cell (p95 65 ms),
and a kernel restart from Notebook's Kernel menu needed no page reload.
Notebook 7.7.0 itself raises one error in the page while it starts
(`Cannot read properties of undefined (reading 'schema')`), also with no
other package installed; the suites ignore that one message.

**JupyterHub.** The hub was JupyterHub 6.3.0 with configurable-http-proxy
5.4.0, its dummy authenticator and its simple local-process spawner, all on
127.0.0.1 (`scripts/e2e-hub-config.py`). The browser signed in through the
hub's login page and reached JupyterLab under `/user/demo/` through the
proxy, with the hub's cookies and no token in the address. That covers the
address prefix, the proxy in front of the kernel's WebSocket and the hub's
sign-in. It does not cover a hub that starts servers in containers or on
other machines (KubeSpawner, DockerSpawner, batch systems), single sign-on,
a proxy on another host with its own timeouts, or shared file systems.

**Idle culling.** A Jupyter server can stop kernels that have been idle for
a while, by the kernel's last output. JupyterHub's idle culler stops whole
servers by the activity they report, which includes their kernels'; that
service was not run here, the figures are for the server's own kernel cull.
Before this change the IDE's resource samples
counted as output every 10 seconds, also after its page was closed. With a
40-second cull, the kernel of a plain notebook was stopped 45 s after its
page closed. A kernel with the IDE was not stopped in the 120 s it was
watched, and its last activity kept advancing every 10 s; now it is stopped
after 145 s (samples stop 120 s after the last word from a page). While the IDE's page
is on screen its resource figures stay live, and that still counts as
activity, as a refreshing page does. A terminal program that keeps printing,
or files that keep changing in a folder that is open in the explorer, also
count: they are output of what you started
([protocol](PROTOCOL.md#periodic-events-and-idle-kernels)).

## JupyterLab 4.7.0 regression (2026-12-24)

On Linux x86_64, the 0.1.0rc2 CI wheel stalled terminal input until a
30-second busy notebook cell finished in JupyterLab 4.7.0. This reproduced
with ipykernel 7.3.0 and 7.4.0 (busy-cell latency about 30 seconds, against
the 500 ms limit in `e2e/responsiveness.mjs`). The same wheel passed with
JupyterLab 4.6.7 and jupyter_server 2.21.2 on both kernel versions
(busy-cell p95 at most 70 ms).

**Cause.** JupyterLab 4.7.0 changed the default of *Settings → Kernels →
Kernel Comms over subshells* to *Disabled*. Widget messages then go to the
kernel's main shell and wait for the running cell. With the rc2 wheel,
setting it back to *One subshell per comm-target* removed the stall
(busy-cell p95 71 ms).

**Fix.** The IDE now asks JupyterLab for a kernel subshell for its own
widget. The setting and other widgets are left as they are
([how it works](IPYKERNEL_LATENCY.md#jupyterlab-47-no-widget-subshell-by-default)).
A wheel built from the fixed source passed these local checks on
2026-12-24, with JupyterLab's default settings:

| Check | JupyterLab 4.7.0, ipykernel 7.4.0 | JupyterLab 4.7.0, ipykernel 7.3.0 | JupyterLab 4.6.3, ipykernel 7.3.0 |
|---|---|---|---|
| `e2e/responsiveness.mjs`: busy-cell p95, limit 500 ms | PASSED, 71–82 ms (3 runs) | PASSED, 75–86 ms (3 runs) | PASSED, 85–108 ms (2 runs) |
| `e2e/jupyter.mjs`: 26 checks, coding agents not started | PASSED | PASSED | PASSED |
| `e2e/restart.mjs` | PASSED | PASSED | PASSED |
| `e2e/dark.mjs` | PASSED | not run | PASSED |

The host was Ubuntu 22.04.5 under WSL2 (Linux x86_64, glibc 2.35) with
headless Chromium 160 driven by Playwright. JupyterLab 4.7.0 ran on
Python 3.12.13 with jupyter_server 2.21.3, and JupyterLab 4.6.3 on Python
3.10.16 with jupyter_server 2.20.0. Both had ipywidgets 8.1.9,
jupyterlab_widgets 3.0.17 and anywidget 0.11.0.

The rc2 CI wheel does not contain the fix. JupyterLab 4.7.0 is not part
of the validated baseline until a CI-built wheel passes the same checks.
With the rc2 wheel, use JupyterLab 4.6.7 or change the setting as above.

## 0.1.0rc2 (2026-12-14)

rc2 was tested locally in Linux JupyterLab and live on Kaggle CPU and
Colab CPU using Windows Chrome 159.0.8154.59. Colab passed in free-tier
reduced mode. Kaggle terminal responsiveness failed the interactive
check. GPU, ARM64, Notebook 7, VS Code and JupyterHub remain untested.
[Windows Chrome validation log](evidence/rc2-windows-chrome/README.md)

### Versions tested

| Component | Version |
|---|---|
| Operating system | Ubuntu 22.04.5 under WSL2, Linux x86_64, glibc 2.35 |
| Python (kernel and server) | 3.12.13 |
| JupyterLab, jupyter_server, jupyter_client | 4.6.7, 2.21.2, 8.10.0 |
| ipykernel | **7.3.0 and 7.4.0** |
| ipywidgets, jupyterlab_widgets, anywidget | 8.1.9, 3.0.17, 0.11.0 |
| comm, traitlets, pyzmq, tornado | 0.2.3, 5.16.1, 27.3.0, 6.6.2 |
| Browser | Chromium 159, headless, driven by Playwright |

Full list: [evidence/rc2-2026-12-14/deps](evidence/rc2-2026-12-14/deps).

### Results in JupyterLab

| Check | ipykernel 7.3.0 | ipykernel 7.4.0 |
|---|---|---|
| Install from the wheel | PASSED | PASSED |
| Browser checks (`e2e/jupyter.mjs`, 28) | PASSED | PASSED after a test fix (see note) |
| Interactive checks (`e2e/interactive.mjs`, 12) | PASSED | PASSED |
| Terminal input while idle, p95 (target < 200 ms) | 70–83 ms | 75–83 ms |
| Terminal input during a busy cell, p95 (target < 500 ms) | 71–81 ms, max 89 ms | 74–89 ms, max 93 ms |
| Restart from the Kernel menu, then relaunch | PASSED | PASSED |
| Restart through the REST API: no terminal shown as connected that cannot respond | PASSED: "not replying" banner after 30 s | PASSED: "Notebook kernel restarted" after 0.6 s |
| REST restart, then reload and relaunch | PASSED | PASSED |
| Claude Code and Codex start signed out, and stop | PASSED | PASSED |
| Dark theme | PASSED | not run |
| Quickstart notebooks, cell by cell, without a person watching | not run | PASSED for both notebooks: every automated step passed; agent steps skipped by default |

The latency rows come from four runs per version on the installed rc2
wheels (40 samples each); details in
[IPYKERNEL_LATENCY.md](IPYKERNEL_LATENCY.md). With rc1 on ipykernel
7.4.0, busy-cell input could wait for the whole cell (29,803 and 30,770 ms
in 2 of 3 runs).

Note on the 7.4.0 browser checks: one suite run failed the reconnection
check because of a race in the test, not in the product
([details](evidence/rc2-2026-12-14/README.md)). With the corrected test,
the final wheel passed all 28 checks on both versions.

The quickstart rows ran the Kaggle and Colab notebooks in local
JupyterLab, where KernelStudio uses its Jupyter provider. They show that
every cell runs. They say nothing about Kaggle or Colab, and nothing about
the GUI as a person sees it.

### Platforms

| Platform | rc2 status |
|---|---|
| JupyterLab 4.6, Linux x86_64 | Validated locally, as above |
| Kaggle CPU | All automated quickstart checks passed. Terminal response took 8.81 s idle and 35.15 s for a command sent during the busy cell. [Report](evidence/rc2-windows-chrome/kernelstudio-quickstart-kaggle.json) |
| Colab CPU | Passed in free-tier reduced mode. Full mode remains unverified. [Report](evidence/rc2-windows-chrome/kernelstudio-quickstart-colab.json) |
| Kaggle and Colab GPU | BLOCKED: no accelerator session |
| Notebook 7, VS Code, JupyterHub | UNTESTED with rc2. Notebook 7 and a local JupyterHub [passed later, from source](#jupyter-notebook-7-and-jupyterhub-2026-12-25) |
| Linux aarch64 | CI built the wheel and passed compiler-free install smoke tests; no ARM64 notebook runtime was tested |
| Optional extras (`hub`, `kaggle`, `data`, `all`) | Python 3.11 or newer. The resolutions for 3.9 to 3.13 audit clean ([audit](SECURITY_AUDIT.md)) |

## 0.1.0rc1 (2026-12-13)

JupyterLab evidence is local Linux x86_64. Hosted CPU results come from actual Windows Chrome sessions. [Kaggle 7bdd84e3](KAGGLE_VALIDATION.md) rendered the IDE. Terminal passes cover basic commands and state only. Rapid echo failed. Reconnection covers explicit studio.show() only. [Colab fb6bdd9f](COLAB_VALIDATION.md) ran in reduced mode. Neither GPU suite was provisioned. The [Kaggle JSON](evidence/kaggle-cpu-2026-12-13/report.json) and [Colab JSON](evidence/colab-cpu-2026-12-13/report.json) support installation, Git initialization, experiment logging and runtime checks. [Workflow evidence](WORKFLOW_VALIDATION.md) supports the hosted project, nbclient, export and restore rows. Those operations used notebook Python with Studio APIs, including a Rust PTY only on Kaggle. [Colab screenshots](COLAB_VALIDATION.md) support rendering, the file tree, editor and sampled CPU display. No matrix pass covers every possible operation.

| Area | JupyterLab 4 | Kaggle CPU | Kaggle GPU | Colab CPU | Colab GPU | Local evidence and limits |
|---|---|---|---|---|---|---|
| Installation | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Four images](evidence/kaggle-adapter/compiler-free.log) and [notebook installer](evidence/rc1-audit/notebook-install.log) |
| GUI rendering | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [11 views](evidence/rc1-audit/browser.json) |
| Communication transport | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Widget and binary probe](evidence/rc1-audit/interactive.json) |
| Interactive terminal | PASSED | PASSED | BLOCKED | BLOCKED | BLOCKED | [Bash, REPL, Vim and TTY](JUPYTER_VALIDATION.md) |
| File explorer | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Explorer and CSV](evidence/rc1-audit/browser.json) and [RPCs](evidence/rc1-audit/runtime-final.json) |
| Code editor | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Conflict](evidence/rc1-audit/04-conflict.png) and [editing](evidence/rc1-audit/interactive.json) |
| Claude Code | BLOCKED | BLOCKED | BLOCKED | BLOCKED | BLOCKED | [First screen and stop only](AGENT_VALIDATION.md) |
| Codex | BLOCKED | BLOCKED | BLOCKED | BLOCKED | BLOCKED | [First screen and stop only](AGENT_VALIDATION.md) |
| Git | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Local stage and commit](evidence/rc1-audit/browser.json) |
| Multi-file project execution | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Studio PTY and file APIs](WORKFLOW_VALIDATION.md) |
| Notebook execution | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Two notebooks via nbclient](WORKFLOW_VALIDATION.md) |
| Model manager | PASSED | UNTESTED | BLOCKED | UNTESTED | BLOCKED | [Public Hub model RPCs](evidence/rc1-audit/hub.json) |
| Dataset manager | PASSED | UNTESTED | BLOCKED | UNTESTED | BLOCKED | [Public Hub RPCs](evidence/rc1-audit/hub.json) and [CSV](evidence/rc1-audit/06-dataset-preview.png) |
| Experiment tracking | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Curve](evidence/rc1-audit/08-experiments.png) and [concurrency](evidence/rc1-audit/pytest.xml) |
| CPU monitoring | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Resources](evidence/rc1-audit/09-resources.png) and [sampling](BENCHMARKS.md) |
| GPU monitoring | BLOCKED | NOT APPLICABLE | BLOCKED | NOT APPLICABLE | BLOCKED | No local accelerator |
| Robotics visualization | PASSED | BLOCKED | BLOCKED | UNTESTED | BLOCKED | [Physics](evidence/rc1-audit/physics.json) and [WebM playback](evidence/rc1-audit/video.png) |
| Export | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Manifest and 20 hashes](evidence/rc1-audit/workflow.json) |
| Restore | PASSED | PASSED | BLOCKED | PASSED | BLOCKED | [Fresh runtime rerun](evidence/rc1-audit/restored.log) |
| Reconnection | PASSED | PASSED | BLOCKED | UNTESTED | BLOCKED | [Refresh and Lab restart](JUPYTER_VALIDATION.md), excludes external restart |
| Security | FAILED | UNTESTED | BLOCKED | UNTESTED | BLOCKED | [Old Python extras fail the audit](SECURITY_AUDIT.md) |
| Policy compliance | NOT APPLICABLE | UNTESTED | BLOCKED | UNTESTED | BLOCKED | Private local server, no hosted terms apply |

Native multi-notebook orchestration is **NOT IMPLEMENTED**. Connectivity across independent notebook sessions is **UNTESTED**. Git push to a hosted remote, private gated assets, authenticated agents and real accelerator telemetry have no pass here. The public Hub checks ran on the first rebuild through the same adapter code. CPU monitoring on Colab covers a rendered sample. Long idle updates and comparison with an external monitor are unverified. See [artifact history](LIVE_VALIDATION_REPORT.md) and [provider behavior](../COMPATIBILITY.md).
