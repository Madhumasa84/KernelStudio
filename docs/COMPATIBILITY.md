# Compatibility matrix

## JupyterLab 4.7.0 regression (2026-12-24)

On Linux x86_64, the 0.1.0rc2 CI wheel stalled terminal input until a
30-second busy notebook cell finished in JupyterLab 4.7.0. This reproduced
with ipykernel 7.3.0 and 7.4.0 (busy-cell latency about 30 seconds, against
the 500 ms limit in `e2e/responsiveness.mjs`). The same wheel passed with
JupyterLab 4.6.7 and jupyter_server 2.21.2 on both kernel versions
(busy-cell p95 at most 70 ms). JupyterLab 4.7.0 is not validated for
interactive use until this regression is resolved; use the tested 4.6.7
combination.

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
| Notebook 7, VS Code, JupyterHub | UNTESTED |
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
