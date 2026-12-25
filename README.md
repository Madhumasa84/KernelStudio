<h1 align="center">KernelStudio</h1>

<p align="center">
  <strong>A Linux development workspace inside a Jupyter notebook cell</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-007EC6?style=flat-square" alt="Apache 2.0 license"></a>
  <a href="pyproject.toml"><img src="https://img.shields.io/badge/Python-3.9%2B-3776AB?logo=python&amp;logoColor=white&amp;style=flat-square" alt="Python 3.9+"></a>
  <a href="docs/COMPATIBILITY.md"><img src="https://img.shields.io/badge/JupyterLab-4.6.7-F37626?logo=jupyter&amp;logoColor=white&amp;style=flat-square" alt="JupyterLab 4.6.7 baseline"></a>
  <a href="docs/COMPATIBILITY.md"><img src="https://img.shields.io/badge/Linux-x86__64-555?logo=linux&amp;logoColor=white&amp;style=flat-square" alt="Linux x86_64"></a>
  <a href="RELEASE_READINESS.md"><img src="https://img.shields.io/badge/preview-0.1.0rc2-8A2BE2?style=flat-square" alt="Preview 0.1.0rc2"></a>
  <a href="https://github.com/Madhumasa84/KernelStudio/actions/workflows/ci.yml?query=branch%3Amain"><img src="https://img.shields.io/github/actions/workflow/status/Madhumasa84/KernelStudio/ci.yml?branch=main&amp;label=CI&amp;logo=github&amp;style=flat-square" alt="CI on main"></a>
  <a href="ARCHITECTURE.md"><img src="https://img.shields.io/badge/runtime-Rust-B7410E?logo=rust&amp;style=flat-square" alt="Rust runtime"></a>
</p>

<p align="center">
  <a href="#quick-install">Quickstart</a> •
  <a href="#explore-the-workspace">Workspace</a> •
  <a href="#compare-experiment-runs">Experiments</a> •
  <a href="#architecture">Architecture</a> •
  <a href="docs/PYTHON_API.md">Python API</a> •
  <a href="#platform-support">Compatibility</a> •
  <a href="#security-and-privacy">Security</a> •
  <a href="#license">License</a>
</p>

---

## Overview

Edit a training script, run it in a terminal, review the Git diff and compare experiment curves without leaving Jupyter. The interface runs in your browser. Scripts and terminals use the files and compute available to your notebook kernel. No browser extension or extra listening port is required.

![KernelStudio showing the file explorer, editor and terminal in a JupyterLab cell](docs/screenshots/jupyterlab/03-editor.png)

## Quick install

**Preview · 0.1.0rc2** — Start with JupyterLab 4.6.7 on Linux x86_64. The kernel machine determines compatibility. Kaggle and Colab have [additional limitations](#platform-support).

### 1. Download the wheel

Use an existing JupyterLab environment with Python 3.9 or newer. The wheel includes the interface and runtime, so you can skip installing Rust and Node.js.

1. Sign in to GitHub and open a successful [CI run from a push to main](https://github.com/Madhumasa84/KernelStudio/actions/workflows/ci.yml?query=branch%3Amain+event%3Apush).
2. Under **Artifacts**, download `dist-x86_64` and extract the ZIP. If the artifact has expired, [build from source](#build-from-source).
3. Upload the extracted `.whl` file to the folder containing your notebook.

### 2. Install in a notebook cell

Replace the example filename with the name of your uploaded wheel. The `%pip` command installs into the active Python kernel’s environment.

```python
%pip install ./REPLACE_WITH_WHEEL_FILENAME.whl
```

**Restart the kernel** once installation finishes.

These builds are temporary snapshots. See [Releases](https://github.com/Madhumasa84/KernelStudio/releases) for published builds and [release readiness](RELEASE_READINESS.md) for validation status.

<details>
<summary><strong>PyPI installation</strong> · Coming after the first release</summary>

KernelStudio is not yet published on PyPI. Once it is available, install it in a notebook cell and restart the kernel.

```python
%pip install --upgrade kernelstudio
```

</details>

### 3. Launch the workspace

Run this in a new cell.

```python
import kernelstudio

studio = kernelstudio.launch()
```

The workspace appears below the cell. The file explorer starts in the kernel’s working directory.

## First steps

**Run your first script.** Create a file called `hello.py`, enter `print("Hello from KernelStudio")`, save it and click **Run**. The output appears in a new terminal.

**Open an existing project.** Pass a repository to `launch()` instead. The IDE asks before it clones it, then opens the folder and its README, and offers to install `requirements.txt` if there is one. **Open a GitHub repository** on the welcome page does the same.

```python
studio = kernelstudio.launch(repo="owner/name")  # or any Git URL
```

| Action | Shortcut |
| --- | --- |
| Find a command | `Ctrl+Shift+P` |
| Expand the workspace | `Ctrl+Shift+F11` |
| Return to the notebook | `Esc` |

[Follow the quickstart](QUICKSTART.md#2-launch) or browse the [screenshots](docs/screenshots/jupyterlab). See the [Python API](docs/PYTHON_API.md) for choosing a workspace root, disabling features or starting a separate session.

## Explore the workspace

| Task | Where to start |
| --- | --- |
| Edit code | Open files in CodeMirror 6, search and replace, run a selection with Shift+Enter and review conflicts when another process edits a file. |
| Check and format code | With `ruff` installed, Python problems are underlined and listed in the **Problems** tab. **Format** (Shift+Alt+F) uses ruff, black or rustfmt, and **Format on Save** is a setting. |
| Complete and navigate Python | With `basedpyright`, `pylsp` or `jedi-language-server` installed: completion while you type, type errors, hover documentation and go to definition (F12). |
| Run a script your way | The arrow beside **Run** sets a file's arguments, environment, working folder and interpreter. Ctrl+Shift+F5 runs the last file again while you edit another. |
| Read a notebook | A `.ipynb` file opens as a read-only page with its code and saved outputs. Nothing in it runs. |
| Run commands | Split terminals, search scrollback or run full-screen tools like Vim and htop in Linux PTYs. |
| Manage files | Upload, download, rename, move and search files. Preview samples of CSV, JSONL, Parquet, images and video. |
| Review changes | Inspect diffs, stage files, commit and manage branches or worktrees. Confirm remote Git operations before they run in a terminal. |
| Try a coding agent | Open **Coding agents** with Ctrl+Alt+A. Launch Claude Code, Codex CLI, Gemini CLI, OpenCode, Aider or a custom CLI. Use a separate worktree to review changes before merging. |
| Monitor jobs | Watch CPU, memory and disk usage. Interrupt or stop processes started by KernelStudio. |
| Find data and models | Search Hugging Face or Kaggle, check licenses and revisions, and monitor downloads. |

For source builds, install optional integrations with `pip install ".[hub]"`,
`pip install ".[kaggle]"`, `pip install ".[data]"` for Parquet, or
`pip install ".[all]"` for all three. Once published, use the matching
`kernelstudio[...]` extra instead of `.`.

## Compare experiment runs

Run this in a notebook cell, then open **Experiments**. The example records two synthetic loss curves in local SQLite. You can compare the runs and export metrics as CSV or JSON.

```python
from kernelstudio import Experiment

for rate in (0.2, 0.5):
    run = Experiment("decay-demo", params={"rate": rate})
    for epoch in range(10):
        run.log({"epoch": epoch, "loss": (1 - rate) ** epoch})
    run.finish()
```

![Experiment curves in the comparison view](docs/screenshots/jupyterlab/08-experiments.png)

## Save and restore work

Hosted sessions can lose their disks. Push reviewed changes to Git or export a workspace before the session ends. Preview the file list first.

```python
studio.export("workspace.zip", dry_run=True)
```

After reviewing the plan, write the archive and download it from the explorer. Keep a copy outside the notebook machine.

```python
studio.export("workspace.zip")
```

In a later session, upload the archive to the workspace and call `studio.restore("workspace.zip")`. Conflicting files stay untouched by default. Archives do not capture running processes or GPU memory.

Call `studio.close()` when finished. This stops the runtime and its terminals, agents and jobs.

## Platform support

| Environment | RC2 observations |
| --- | --- |
| JupyterLab 4.6.7 on Linux x86_64 | Local browser and interactive checks passed with ipykernel 7.3.0 and 7.4.0. In JupyterLab 4.7.0 the rc2 wheel stalled terminal input during a busy cell. The fix in this source tree passed the local browser checks; see the [compatibility matrix](docs/COMPATIBILITY.md). |
| Kaggle CPU | The widget loaded, but terminal output took 8.81 seconds even at idle. Avoid interactive work and credential entry. The input dataset directory is read-only. The source tree reworks this transport and adds a command line for typing over the slow link; in [one Kaggle session](docs/KAGGLE_VALIDATION.md) a typed command answered in 1.5 seconds and a line from the command line in 0.6. Input still waits while a cell runs, and the release gate is not met. |
| Google Colab CPU | Reduced mode passed on the free tier. Terminals and agents default to off. Full mode requires permission and a positive compute-unit balance and remains unverified. |

GPU telemetry, ARM64 and authenticated Claude Code and Codex workflows still need validation. Follow each provider's rules. The [hosted validation report](docs/evidence/rc2-windows-chrome/README.md) describes the tested sessions.

## Security and privacy

**Terminals and agents have your notebook user's permissions.** A worktree separates changes but provides no operating-system isolation. Run trusted commands and review agent prompts. The file explorer confines operations to workspace roots and checks revisions before writing. Exports filter known credential paths and patterns, but secrets embedded in source files can still leak. Inspect archives before sharing.

Read the [security model](SECURITY.md), [dependency audit](docs/SECURITY_AUDIT.md) and [privacy notes](PRIVACY.md).

## Troubleshooting

- **No widget appears.** Check the notebook's `sys.executable`, run `python -m kernelstudio doctor` in the same environment and inspect `studio.diagnostics()` if launch succeeded.
- **The kernel restarted outside the browser.** Reload the page and rerun the launch cell.
- **A hosted terminal stalls.** Check whether the previous command completed before submitting it again.

See [Troubleshooting](TROUBLESHOOTING.md) for provider-specific checks.

## Architecture

| Where | Component | What it does |
| --- | --- | --- |
| Browser | [React and TypeScript](frontend/src) | Displays the editor, file explorer and terminal inside the notebook output. |
| Python kernel | [KernelStudio package](python/kernelstudio) | Detects the notebook provider, starts a session and relays widget messages. |
| Linux host | [Rust runtime](crates/ks-runtime) | Manages workspace files, Git, terminals and child processes over private pipes. |

When you click **Run**, the runtime starts a separate process. It can read saved files, but it cannot see variables held in the notebook’s Python session. Save any results you need before calling `studio.close()`.

[Architecture diagram and session lifecycle](ARCHITECTURE.md) · [Message protocol](docs/PROTOCOL.md) · [Security model](SECURITY.md)

## Development

### Build from source

Use Linux with Git, Python 3.12 and venv, a C linker, rustup, Node.js 20+ and pnpm 10. Rustup reads the pinned toolchain from [rust-toolchain.toml](rust-toolchain.toml). The core package supports Python 3.9+, and optional integrations require 3.11+. A GPU is optional.

Run these commands in a shell. The frontend build must finish before Python packaging so the widget includes its JavaScript and CSS.

```bash
git clone https://github.com/Madhumasa84/KernelStudio.git
cd KernelStudio
python3.12 -m venv .venv
source .venv/bin/activate
(cd frontend && pnpm install --frozen-lockfile && pnpm run build)
python -m pip install . "jupyterlab==4.6.7" ipykernel
python -m kernelstudio doctor
jupyter lab
```

Open a Python notebook in the new JupyterLab session and [launch the workspace](#3-launch-the-workspace).

After the local setup, run these checks from the repository root with the virtual environment active.

```bash
cargo test --workspace
(cd frontend && pnpm run typecheck && pnpm test)
python -m pip install pytest
python -m pytest python/tests
```

See the [development guide](docs/DEVELOPMENT.md) for editable installs, wheel builds and browser tests. Read the [architecture](ARCHITECTURE.md) and [protocol](docs/PROTOCOL.md) before changing the runtime boundary.

[Contributing](CONTRIBUTING.md) · [Issues](https://github.com/Madhumasa84/KernelStudio/issues) · [Roadmap](ROADMAP.md) · [Changelog](CHANGELOG.md) · [Screenshots](docs/screenshots/jupyterlab)

## License

© 2026 KernelStudio contributors

KernelStudio is open source under the [Apache License 2.0](LICENSE). You can use, modify and distribute it, including in commercial products, subject to the license terms.

**Redistributing KernelStudio?** Include a copy of the license, mark modified files prominently and preserve applicable attribution notices. See section 4 of the license for the full conditions.

| Document | What it covers |
| --- | --- |
| [NOTICE](NOTICE) | Project copyright and attribution |
| [Third-party licenses](THIRD_PARTY_LICENSES.md) | Separate terms and notices for bundled Rust and JavaScript dependencies |
| [Contributing](CONTRIBUTING.md) | Contribution terms and commit sign-off |

External services, coding agents, models and datasets have their own terms. Check them before use or redistribution.

KernelStudio is an independent project unaffiliated with Kaggle, Google, Anthropic, OpenAI or Project Jupyter.
