# KernelStudio

**Turn your cloud notebook into an AI-powered development machine.**

KernelStudio puts an IDE inside a notebook output cell: a real Linux
terminal, a code editor, a file explorer, Git, a resource monitor, and
coding agents such as Claude Code and Codex CLI. They all run on the
notebook's own machine. A small Rust runtime does the systems work. No
browser extension, local IDE or extra server is needed.

```python
%pip install kernelstudio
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
* Workspace export and restore that excludes credentials:
  `studio.export("workspace.zip")`.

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
permissions. See SECURITY.md in the repository.

Apache-2.0 licensed. Not affiliated with Kaggle, Google, Anthropic, OpenAI or
Project Jupyter.
