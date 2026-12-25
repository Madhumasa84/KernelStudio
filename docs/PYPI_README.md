<h1 align="center">KernelStudio</h1>

<p align="center">
  <strong>A Linux development workspace inside a Jupyter notebook cell</strong>
</p>

<p align="center">
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-007EC6?style=flat-square" alt="Apache 2.0 license"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/pyproject.toml"><img src="https://img.shields.io/badge/Python-3.9%2B-3776AB?logo=python&amp;logoColor=white&amp;style=flat-square" alt="Python 3.9+"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/docs/COMPATIBILITY.md"><img src="https://img.shields.io/badge/JupyterLab-4.6.7-F37626?logo=jupyter&amp;logoColor=white&amp;style=flat-square" alt="JupyterLab 4.6.7 baseline"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/docs/COMPATIBILITY.md"><img src="https://img.shields.io/badge/Linux-x86__64-555?logo=linux&amp;logoColor=white&amp;style=flat-square" alt="Linux x86_64"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/RELEASE_READINESS.md"><img src="https://img.shields.io/badge/preview-0.1.0rc2-8A2BE2?style=flat-square" alt="Preview 0.1.0rc2"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/Madhumasa84/KernelStudio/ci.yml?branch=main&amp;label=CI&amp;logo=github&amp;style=flat-square" alt="CI on main"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/ARCHITECTURE.md"><img src="https://img.shields.io/badge/runtime-Rust-B7410E?logo=rust&amp;style=flat-square" alt="Rust runtime"></a>
</p>

<p align="center">
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#quick-install">Quickstart</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#explore-the-workspace">Workspace</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#compare-experiment-runs">Experiments</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#architecture">Architecture</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/docs/PYTHON_API.md">Python API</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#platform-support">Compatibility</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#security-and-privacy">Security</a> •
  <a href="https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#license">License</a>
</p>

---

## Overview

Edit files, run scripts, review Git changes and compare experiments inside
Jupyter. The interface runs in your browser. A Rust process on the kernel
host manages terminals and files through the existing notebook connection.

## Install and launch

For preview builds, follow the [wheel installation guide](https://github.com/Madhumasa84/KernelStudio/blob/main/README.md#quick-install).
For a published PyPI release, run this in a notebook cell.

```python
%pip install kernelstudio
```

Restart the kernel, then run a new cell.

```python
import kernelstudio
studio = kernelstudio.launch()
```

## Features

* Interactive terminals (PTYs) with flow control, split view, search and
  reconnect.
* CodeMirror 6 editor: tabs, 10 languages plus plain text, diffs, conflict
  detection for files changed by agents.
* File explorer confined to the workspace, with uploads, downloads and
  read-only dataset folders.
* Coding agents: Claude Code, Codex CLI, Gemini CLI, OpenCode, Aider or
  your own. Each runs natively in its own terminal, optionally on its own
  Git worktree.
* Git, process manager, cgroup-aware CPU/RAM/GPU/disk dashboard.
* Hugging Face and Kaggle model and dataset browsing, downloads and
  sampled previews.
* Local experiment tracking:
  ```python
  from kernelstudio import Experiment
  run = Experiment("rl-training")
  run.log({"epoch": 1, "loss": 0.21, "reward": 120.5})
  run.finish()
  ```
* Workspace export and restore with filters for known credential paths. Review archives before sharing. Preview the export with
  `studio.export("workspace.zip", dry_run=True)`.

Works without a GPU. Wheels contain the prebuilt runtime for Linux
(glibc 2.17+), so no compiler is needed. The x86_64 wheel is tested. aarch64
wheels are built by the release workflow but have not been tested yet.

## Platform status

| Platform | Status |
|---|---|
| JupyterLab 4.6.7 (Linux x86_64) | Validated end to end with ipykernel 7.3 and 7.4. The terminal stall of rc2 in JupyterLab 4.7.0 is fixed and passed local browser checks; 4.7.0 is not yet part of the validated baseline |
| Kaggle CPU | Experimental. The rc2 live report failed terminal responsiveness; do not use credentials or sensitive data |
| Google Colab CPU | Experimental. rc2 passed only in reduced mode; terminal and agents remain off by default |

## Optional extras

`kernelstudio[hub]` (Hugging Face), `kernelstudio[kaggle]`,
`kernelstudio[data]` (Parquet previews), `kernelstudio[all]`. These need
Python 3.11 or newer. On Python 3.9 and 3.10 they install nothing, because
the newest dependency releases that still install there have security
advisories with no fix. The core package supports Python 3.9+.

## Security

File access is confined to workspace roots. Destructive and remote actions
need confirmation, and rendered content is treated as untrusted. There is
no OS-level sandbox: terminals and agents run with the notebook's
permissions. Read the [security model](https://github.com/Madhumasa84/KernelStudio/blob/main/SECURITY.md)
and [architecture overview](https://github.com/Madhumasa84/KernelStudio/blob/main/ARCHITECTURE.md).

## License

KernelStudio is distributed under the [Apache License 2.0](https://github.com/Madhumasa84/KernelStudio/blob/main/LICENSE).
See the [project notice](https://github.com/Madhumasa84/KernelStudio/blob/main/NOTICE) and
[third-party licenses](https://github.com/Madhumasa84/KernelStudio/blob/main/THIRD_PARTY_LICENSES.md) for attribution and bundled dependency terms.

KernelStudio is independent of Kaggle, Google, Anthropic, OpenAI and Project Jupyter.
