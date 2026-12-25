# Python API

```python
import kernelstudio
from kernelstudio import Experiment
```

## Launching the IDE

### `kernelstudio.launch(provider=None, *, height=760, colab_paid_runtime=False, features=None, root=None, new=False, repo=None) -> Studio`

Starts the runtime and displays the IDE in the current output cell. If a
session is already running, it is shown again (pass `new=True` for a second
independent session).

| Parameter | Meaning |
|---|---|
| `provider` | `"kaggle"`, `"colab"` or `"jupyter"`. Detected automatically when omitted |
| `height` | Height of the IDE in the cell in pixels, 360 to 4000: a number or a string such as `"800px"`. Where the notebook shows less than that at a time, the IDE is as tall as what it shows. Use the expanded-mode button (Ctrl+Shift+F11) for more room |
| `colab_paid_runtime` | Colab only. Literal True confirms permission and a positive compute-unit balance, which enables the terminal and agents (COMPATIBILITY.md). Ignored elsewhere |
| `features` | Turn features off, e.g. `{"agents": False, "models": False}`. Names: `terminal`, `agents`, `git`, `models`, `datasets`, `experiments`, `workspace`. Features cannot be turned on where the provider disabled them |
| `root` | Workspace folder for standard Jupyter (default: the kernel's working directory) |
| `new` | Start a separate session instead of reusing the running one |
| `repo` | A Git repository to open: `"owner/name"` on GitHub, or a URL (`https://`, `ssh://`, `git://` or `user@host:path`). See below |

With `repo`, the IDE shows **Clone repository?** and clones only after you
confirm, into a folder named after the repository in the first writable
workspace root. The clone runs in a terminal, so the `git` and `terminal`
features must be on. When it succeeds, the folder and its README open, and
if the repository has a `requirements.txt` you are asked whether to run
`pip install -r requirements.txt` with the notebook's Python. Nothing is
installed without that answer. If a folder of that name already exists, it
is shown as it is and nothing is cloned. Python does not contact the
repository; it only passes the name to the IDE.

### `kernelstudio.current(headless_ok=True) -> Studio`

The running session. With `headless_ok`, a session without UI is started
if none exists, so scripts can call `export()`.

### `kernelstudio.export(path="workspace.zip", **kwargs)` / `kernelstudio.restore(path="workspace.zip", dest="", **kwargs)`

Shortcuts for `current().export(...)` and `current().restore(...)`.

### `kernelstudio.colab_mount_drive(mountpoint="/content/drive") -> str`

Colab only. Opens Colab's own consent dialog to mount Google Drive. Drive
then appears as a workspace root. KernelStudio never mounts Drive by itself.

## `Studio`

| Member | Meaning |
|---|---|
| `show()` | Display the IDE in the current cell (takes the session from older views) |
| `restart()` | Stop the runtime and everything it started, then start a new one. Files and experiments are kept |
| `close()` | Stop terminals, agents and jobs, then the runtime. Returns its exit code |
| `capabilities` | The provider's capability report (transports, features with reasons, limits, persistence) |
| `diagnostics(network=False)` | Capabilities plus environment checks and the runtime's last log lines |
| `frontend_status()` | Call in a later cell. `connected` tracks the handshake and `confirmed` indicates that the current view acknowledged a matching reply. Neither establishes successful rendering. On Kaggle, `transport` adds where a frame's time goes: p50, p95 and max of `queue_ms` (waiting in the browser), `link_ms` (the notebook's widget link) and `kernel_ms` (Python), and `woken_pulls` counts output fetched after the kernel woke the page |
| `request(method, timeout=300, **params)` | Call a runtime method directly (docs/PROTOCOL.md). Destructive methods still need `confirm=True` |
| `export_plan(source="", dest=None)` | Classify every file an export would consider (`include`, `optional`, `secret`, `blocked`, `skip`), with reasons |
| `export(path, ...)` | Write a manifest-based archive (below) |
| `restore(path, dest, ...)` | Restore an archive (below) |

### `Studio.export(path="workspace.zip", *, source="", include_optional=(), exclude=(), allow_flagged=(), experiments=True, settings=True, pip_freeze=True, overwrite=False, dry_run=False, quiet=False) -> dict`

Exports files classified `include`, plus `optional` files matching the glob
patterns in `include_optional` (e.g. `["checkpoints/best.pt"]`), minus
`exclude` patterns. Files flagged as possible secrets are exported only if
listed in `allow_flagged`. Credentials, keys, agent sign-in data, shell
history and `.git` are never exported. `experiments` adds the experiment
database, `settings` the IDE settings, and `pip_freeze` the output of
`pip freeze` as dependency metadata. `dry_run=True` returns the selection
without writing. The archive contains `kernelstudio-manifest.json` with a
SHA-256 for every file.

```python
studio = kernelstudio.launch()
plan = studio.export("workspace.zip", dry_run=True)    # review first
studio.export("workspace.zip", include_optional=["checkpoints/best.pt"])
```

### `Studio.restore(path="workspace.zip", dest="", *, overwrite=False, experiments=True, settings=False, dry_run=False, quiet=False) -> dict`

Validates the archive (SECURITY.md), then writes its files under `dest`
(relative to the workspace). Existing files with different content are
reported as conflicts and left alone unless `overwrite=True`. `experiments`
merges the archived runs into the local database. `settings` replaces the
IDE settings. Running processes, terminals and GPU memory are never part of
an archive.

## `Experiment`

```python
from kernelstudio import Experiment

run = Experiment("rl-training", params={"lr": 3e-4, "gamma": 0.99})
for epoch in range(10):
    run.log({"epoch": epoch, "loss": 0.21, "reward": 120.5})
run.finish()

# or
with Experiment("rl-training") as run:      # marked "failed" if the block raises
    run.log({"loss": 0.2})
```

### `Experiment(name, run_name=None, params=None, tags=None, data_dir=None, capture_git=True)`

Starts a run. Runs with the same `name` are grouped and can be compared in
the Experiments panel. When a run starts, it records:
* Python version, platform, CPU count and `CUDA_VISIBLE_DEVICES`;
* the detected provider;
* versions of numpy, torch, jax, tensorflow, transformers, scikit-learn
  and kernelstudio, when installed;
* with `capture_git`, the Git commit, branch and whether the working tree
  is dirty.

| Method | Meaning |
|---|---|
| `log(metrics, step=None)` | Record numeric metrics. `step` defaults to an auto-incrementing counter. Non-numeric, NaN and infinite values are skipped with one warning per key |
| `log_params(params)` | Add or update hyperparameters |
| `log_artifact(path, kind="artifact", name=None, revision=None, meta=None)` | Reference a file such as a checkpoint (`kind="checkpoint"`). The file is not copied |
| `log_model(name, revision=None, uri=None, **meta)` | Record the model and revision used, e.g. a Hugging Face repo id |
| `log_dataset(name, revision=None, uri=None, **meta)` | Record the dataset and revision used |
| `flush()` | Write buffered metrics now |
| `finish(status="completed")` | Flush and mark the run finished. Also runs at interpreter exit for unfinished runs |

**Storage and integration contract (version 1).** Runs go to
`experiments.db` (SQLite, WAL mode) in the KernelStudio data directory. The
directory comes from `KERNELSTUDIO_DATA_DIR`, which KernelStudio sets in
every terminal and job it starts, so a training script run from the IDE
writes where the IDE reads. Otherwise it is the platform default, or pass
`data_dir`. Any number of processes can write at once: SQLite's locking with
a busy timeout serializes them. Metrics are buffered and written every 100
points, every 2 seconds, and at `finish()`, so logging in a tight loop does
not hit the disk each time. The schema version is SQLite's `user_version`
(`experiments_schema.sql`). There is no network endpoint.

Exports: CSV and JSON from the Experiments panel (`exp.export`).

## `kernelstudio.feasibility`

Platform validation, as used by `notebooks/feasibility_*.ipynb`.

| Function | Meaning |
|---|---|
| `run(studio=None, *, agents=(), network=False, close=False)` | Run the checks through the session's runtime and return a report. The checks cover environment, capabilities, runtime, frontend transport, files (including traversal, revision conflicts and read-only roots), terminal, Git, resources, agent detection, experiments, export exclusion and cleanup. `agents` names agents to launch for 5 seconds and stop (never sent a prompt). `network` tests outbound access to `pypi.org:443`. Work happens in a temporary folder that is removed afterwards |
| `close(studio, report=None)` | Close the session, check that no process is left, and add the result to `report` |
| `save(report, path=None)` | Write the report as JSON |
| `summary(report)` | A short text table |

Each check is `passed`, `failed` or `skipped` (with the reason). The report
holds no environment variables, user names or credentials. Home directory
paths are shortened to `~`.

## Command line

```bash
python -m kernelstudio version
python -m kernelstudio doctor [--network] [--provider kaggle|colab|jupyter]
python -m kernelstudio capabilities [--provider ...]
```

## Environment variables

| Variable | Meaning |
|---|---|
| `KERNELSTUDIO_DATA_DIR` | Data directory (settings, experiments). Set by KernelStudio in its terminals |
| `KERNELSTUDIO_RUNTIME` | Path to a runtime binary (development only) |
| `KERNELSTUDIO_PYTHON` | Set in terminals: the kernel's interpreter |
