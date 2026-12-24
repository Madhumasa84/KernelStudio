# 0.1.0rc2 local evidence, 2026-12-14

This directory holds the test results behind release candidate 2. All
browser tests ran locally:

* Linux x86_64 under WSL2 (Ubuntu 22.04, glibc 2.35);
* JupyterLab 4.6.7, with ipykernel 7.3.0 and 7.4.0;
* headless Chromium 159.

Kaggle, Colab, GPU, ARM and signed-in coding agents were **not** tested.
Nothing here is evidence about them.

The files were copied from a temporary working directory and sanitized:

* the repository, home directory, host name and user name are replaced
  with `<repo>`, `<home>`, `<host>` and `<user>`;
* temporary directories are replaced with `<scratch>`, `<tmp>` and
  `<e2e-fixture>`;
* JupyterLab tokens are replaced with `<redacted>`.

The collector script (`harness/preserve_rc2.py`) refuses to finish if any
of these remain. `evidence.sha256` lists every file.

Two builds of 0.1.0rc2 were tested:

| Wheel SHA-256 | Tested by |
|---|---|
| `d59334ae15397ac62f06f8ef8f10177e9407a4ce0cc6d113680e3dec86eeff99` | The full suite (`suite` folders). Superseded: it differs from the final build only in the Kaggle sign-in sentence of `providers/kaggle.py` |
| `f5bfb1334004c7713ac80f62e65de2b92b726fdc870986f0721ebfd54c5702d8` | The final smoke run (`final` folders) and the quickstart dry runs. This is the build in `dist/` |

| Path | Contents |
|---|---|
| `artifacts.sha256` | The final wheel, sdist and SBOM in `dist/` |
| `source.sha256` | SHA-256 of every source file of the tested tree |
| `deps/` | `pip freeze` of the test environment with each ipykernel version, and the tool versions (`tools.txt`) |
| `audit/` | `pip-audit` of the optional extras on Python 3.9 to 3.13, before (rc1) and after (rc2) the change to the extras |
| `latency/development/` | Busy-cell latency runs during the investigation: the rc1 wheel and the source tree with the fix, on both ipykernel versions |
| `latency/suite/`, `latency/final/` | The same measurement on the installed rc2 wheels: three runs per ipykernel version in the suite, one in the final smoke run |
| `latency/repro/` | `e2e/comm_routing_repro.mjs`: a plain anywidget without KernelStudio, on both ipykernel versions |
| `latency/summary.json` | p50, p95, p99 and maximum of every run above |
| `browser/*/<ipykernel>-jupyter` | The 28 browser checks (`e2e/jupyter.mjs`), with screenshots |
| `browser/suite/<ipykernel>-interactive` | The 12 interactive checks (`e2e/interactive.mjs`) |
| `browser/*/<ipykernel>-restart` | Restarts from the Kernel menu and through the REST API (`e2e/restart.mjs`) |
| `browser/suite/dark` | The dark-theme check |
| `browser/*/console/` | Console output of every run |
| `quickstart/` | The cell-by-cell dry run of the quickstart notebooks in local JupyterLab (`e2e/quickstart.mjs`) |
| `logs/` | JupyterLab logs of the final runs, the wheel build, and the trace that located the restart-recovery bug |
| `harness/` | The scripts that started JupyterLab, ran the suite and collected this directory |

**One failure in the suite.** On ipykernel 7.4.0, `browser/suite/7.4.0-jupyter`
failed one of its 28 checks: "Reconnecting from a new tab restores
terminals and scrollback".

* Two reruns gave one pass (scrollback after 27 ms) and one failure,
  although the scrollback appeared after 46 ms
  (`logs/final-7.4.0-jupyter-rerun-*.txt`).
* The cause was a race in the test. Each IDE view that takes the
  session resets its terminals and replays their scrollback. When
  JupyterLab has autosaved the notebook, the new tab shows two views in a
  row, and the test sampled the pane during the second redraw.
* `e2e/jupyter.mjs` now requires the scrollback to be shown, and still
  shown 1.5 s later. The final smoke run uses that version.

The root cause and the measurements are explained in
[docs/IPYKERNEL_LATENCY.md](../../IPYKERNEL_LATENCY.md). The release
decision is in [RELEASE_READINESS.md](../../../RELEASE_READINESS.md).
