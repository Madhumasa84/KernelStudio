# Quickstart

## 1. Install

Use a fresh kernel and the [audited wheel](docs/evidence/kaggle-adapter/SHA256SUMS) in the local dist directory. RC1 has not been published. Kaggle CPU uses experimental synchronized widgets. Use private synthetic data and keep credentials out. If output stalls, check the last action before repeating it. The hosted [Kaggle](docs/KAGGLE_VALIDATION.md) and [Colab](docs/COLAB_VALIDATION.md) checks use a pinned installer. In a local notebook opened from the repository root, run

```python
%pip install ./dist/kernelstudio-0.1.0rc2-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl
```

The wheel contains the prebuilt Rust runtime and the frontend. No compiler,
Node.js or Rust toolchain is needed. Optional extras:

| Extra | Adds |
|---|---|
| `kernelstudio[hub]` | Hugging Face model and dataset search and downloads (`huggingface_hub`) |
| `kernelstudio[kaggle]` | Kaggle model and dataset search and downloads outside Kaggle notebooks |
| `kernelstudio[data]` | Parquet previews (`pyarrow`) |
| `kernelstudio[all]` | All of the above |

Use Python 3.12 for optional dependencies. See [open advisories](docs/SECURITY_AUDIT.md). Enable Internet only where allowed.

## 2. Launch

```python
import kernelstudio
studio = kernelstudio.launch()
```

The IDE opens in the output cell. Ctrl+Shift+F11 (or the button at the right
of the status bar) expands it to fill the browser window. Esc returns.

On Google Colab, the terminal and agents are off by default (see
COMPATIBILITY.md). Only enable full mode when permitted and with a positive compute-unit balance. Close any existing instance first.

```python
studio = kernelstudio.launch(colab_paid_runtime=True)
```

## 3. Use it

* **Terminal:** the bottom panel. **+** adds a terminal, the split button
  shows two side by side, and Ctrl+Shift+` opens a new one.
* **Files:** the explorer on the left. Click to open. Drag files in, or use
  upload. On Kaggle, `/kaggle/input` is read-only.
* **Run code:** **Run** in the editor runs the current file in a new
  terminal. **Run selection** (Shift+Enter) runs the selected lines, or the
  current line, of a Python, shell or JavaScript file the same way.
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
