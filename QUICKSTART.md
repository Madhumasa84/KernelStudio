# Quickstart

## 1. Install

The first PyPI release is not published yet. When it is available, run this
in the notebook kernel and restart the kernel before launching KernelStudio:

```python
%pip install --upgrade kernelstudio
```

The release wheel includes the frontend and prebuilt Rust runtime; no compiler,
Node.js or Rust toolchain is needed. For a fresh local JupyterLab install, use
the tested baseline in one shell:

```bash
python -m pip install kernelstudio "jupyterlab==4.6.7" ipykernel
python -m kernelstudio doctor
jupyter lab
```

Until the first release is published, the install commands above cannot
download KernelStudio from PyPI. Maintainers testing candidate wheels should
follow [the checksum-pinned validation instructions](MANUAL_VALIDATION.md);
do not use an old wheel from a local `dist/` directory as release evidence.

Optional integrations:

| Extra | Adds |
|---|---|
| `kernelstudio[hub]` | Hugging Face model and dataset search and downloads (`huggingface_hub`) |
| `kernelstudio[kaggle]` | Kaggle model and dataset search and downloads outside Kaggle notebooks |
| `kernelstudio[data]` | Parquet previews (`pyarrow`) |
| `kernelstudio[all]` | All of the above |

Optional integrations require Python 3.11+. See [open advisories](docs/SECURITY_AUDIT.md). Enable Internet only where allowed.

## 2. Launch

```python
import kernelstudio
studio = kernelstudio.launch()
```

The IDE opens in the output cell. Ctrl+Shift+F11 (or the button at the right
of the status bar) expands it to fill the browser window. Esc returns.

To open a repository instead of an empty workspace:

```python
studio = kernelstudio.launch(repo="owner/name")  # GitHub, or any Git URL
```

The IDE asks before it clones. The clone runs in a terminal, where a private
repository asks for credentials. Afterwards the folder and its README open,
and you are offered `pip install -r requirements.txt` if the repository has
that file. **Open a GitHub repository** on the welcome page starts the same
steps. It needs the terminal, so it is not available in Colab's reduced
mode, and on Kaggle the notebook needs **Internet** switched on.

On Google Colab, the terminal and agents are off by default (see
COMPATIBILITY.md). Only enable full mode when permitted and with a positive compute-unit balance. Close any existing instance first.

```python
studio = kernelstudio.launch(colab_paid_runtime=True)
```

## 3. Use it

* **Terminal:** the bottom panel. **+** adds a terminal, the split button
  shows two side by side, and Ctrl+Shift+` opens a new one. On a slow link
  (Kaggle), type in the command line under the terminal and press Enter to
  send the line; click the terminal itself for full-screen programs.
* **Files:** the explorer on the left. Click to open. Drag files in, or use
  upload. On Kaggle, `/kaggle/input` is read-only.
* **Run code:** **Run** in the editor (Ctrl+F5) runs the current file in a
  new terminal. **Run selection** (Shift+Enter) runs the selected lines, or
  the current line, of a Python, shell or JavaScript file the same way.
  * The arrow beside **Run** opens the file's run options: arguments,
    environment variables (`NAME=value`, one on each line), working folder
    and interpreter. They are kept with your settings as plain text and
    are left out of workspace exports, so set a secret in the terminal
    instead.
  * **Run again** (Ctrl+Shift+F5) repeats the last run, whichever file is
    in front.
* **Check and format code:** with `ruff` in the notebook's environment
  (`pip install ruff`), problems in Python files are underlined when a
  file is opened or saved and listed in the **Problems** tab of the bottom
  panel. **Format** (Shift+Alt+F) formats Python with ruff or black and
  Rust with rustfmt; **Format on Save** is in Settings.
* **Completion, types and definitions:** run `pip install basedpyright` in a
  terminal, then **Restart the Python language server** in the command
  palette. Python files get completion while you type (or Ctrl+Space), type
  errors, documentation on hover, and F12 or Ctrl+click to go to a
  definition. `python-lsp-server` and `jedi-language-server` work too.
* **Notebooks:** a `.ipynb` file opens as a read-only page with its saved
  outputs. **Open as text** shows its JSON.
* **Coding agents:** the **Coding agents** button low in the activity bar
  (Ctrl+Alt+A). Launch an installed agent, or install one after confirming the command. Sign in the
  way the agent asks, in its terminal. Tick **Work on a separate Git branch
  (worktree)** to keep several agents apart.
* **Everything else:** Ctrl+Shift+P opens the command palette.

## 4. Track an experiment

```python
from kernelstudio import Experiment

run = Experiment("rl-training", params={"lr": 3e-4})
for epoch in range(10):
    run.log({"epoch": epoch, "loss": 1 / (epoch + 1), "reward": 10 * epoch})
run.finish()
```

This also works from a script run in a KernelStudio terminal. Open the
**Experiments** view in the activity bar to see curves and compare runs.

## 5. Save your work

A notebook session's disk is temporary. Before it ends, choose one:

* **Git:** commit, then push from the Git view. The push runs in a terminal
  so your credentials stay with Git.
* **Export:**
  ```python
  studio.export("workspace.zip", dry_run=True)   # review what would be included
  studio.export("workspace.zip")
  ```
  Then download it from the explorer. On Kaggle, files in `/kaggle/working`
  are kept as notebook output when you save a version. Restore later with
  `studio.restore("workspace.zip")`.
* **Hugging Face Hub:** `huggingface-cli upload` in a terminal.

Exports exclude credentials, but cannot guarantee that your source code is
free of hardcoded secrets. Review the list before sharing.

## 6. Close

```python
studio.close()
```

This stops every terminal, agent and job, then the runtime. Restarting the
kernel does the same.

Problems? See [TROUBLESHOOTING.md](TROUBLESHOOTING.md) or run
`python -m kernelstudio doctor`.
