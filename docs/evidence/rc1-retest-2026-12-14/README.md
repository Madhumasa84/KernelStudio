# 0.1.0rc1 local retest, 2026-12-14

This directory holds the output of a complete local retest of the
0.1.0rc1 source. The checks ran on Linux x86_64 (WSL2), with JupyterLab
4.6.7 and headless Chromium. Kaggle, Colab, GPU, ARM and signed-in agents
were not tested.

The files were copied from a temporary working directory and sanitized:

* the repository, home directory, host name and user name are replaced
  with `<repo>`, `<home>`, `<host>` and `<user>`;
* temporary directories are replaced with `<scratch>`, `<tmp>` and
  `<e2e-fixture>`;
* JupyterLab tokens are replaced with `<redacted>`.

They contain no credentials. `evidence.sha256` lists every file.

| Path | Contents |
|---|---|
| `source.sha256` | SHA-256 of every source file that was tested (221 files) |
| `artifacts.sha256` | The published rc1 artifacts in `dist/`, and the wheel and sdist rebuilt from the same source for the retest |
| `deps/` | `pip freeze` of the test environments, and `pip-audit` of the core install and of `[all]` on Python 3.9, 3.10 and 3.12 |
| `logs/` | Build, test, fuzz, smoke and JupyterLab logs |
| `browser/light`, `browser/dark` | The 28 browser checks (`e2e/jupyter.mjs`, `e2e/dark.mjs`) and their screenshots |
| `browser/interactive*` | The 12 interactive checks (`e2e/interactive.mjs`) with ipykernel 7.4.0 and 7.3.0 |
| `browser/restart`, `restart-controls.jsonl`, `harness/` | Kernel restart experiments: KernelStudio, a plain cell and a plain ipywidgets slider, restarted from the Kernel menu and through the REST API |
| `notebooks/` | Headless runs of the generated notebooks |
| `workflow/`, `live/` | ML workflow run, and live Git and Hugging Face checks |

The findings are summarized in `RELEASE_READINESS.md`. The 0.1.0rc2
fixes, and the evidence for them, are in `../rc2-2026-12-14/`.
