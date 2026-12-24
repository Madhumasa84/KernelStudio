"""Lightweight local experiment tracking.

>>> from kernelstudio import Experiment
>>> run = Experiment("rl-training")
>>> run.log({"epoch": 1, "loss": 0.21, "reward": 120.5})
>>> run.finish()

Runs are stored in a local SQLite database (``experiments.db`` in the
KernelStudio data directory). There is no network endpoint: scripts in any
process write to the same file, and SQLite's locking (WAL mode with a busy
timeout) keeps concurrent writers safe. Metrics are buffered and written in
batches (every 100 points, every 2 seconds, and on ``finish``), so logging
inside a training loop costs microseconds, not a disk sync.

Integration contract (versioned): the database location comes from the
``KERNELSTUDIO_DATA_DIR`` environment variable, which KernelStudio sets in
every terminal it opens; otherwise it is the platform default. The schema
version is SQLite's ``user_version`` (currently 1, see
``experiments_schema.sql``).
"""

from __future__ import annotations

import atexit
import json
import math
import os
import platform
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
import warnings
import weakref
from pathlib import Path
from typing import Any, Dict, Mapping, Optional, Union

SCHEMA_VERSION = 1
FLUSH_EVERY = 100
FLUSH_SECONDS = 2.0


def default_data_dir() -> Path:
    env = os.environ.get("KERNELSTUDIO_DATA_DIR")
    if env:
        return Path(env)
    if Path("/kaggle/working").is_dir():
        return Path("/kaggle/working/.kernelstudio")
    if Path("/content").is_dir() and ("google.colab" in sys.modules or os.environ.get("COLAB_RELEASE_TAG")):
        return Path("/content/.kernelstudio")
    return Path.cwd() / ".kernelstudio"


def _schema() -> str:
    try:
        from importlib.resources import files

        return (files("kernelstudio") / "experiments_schema.sql").read_text()
    except Exception:
        return (Path(__file__).with_name("experiments_schema.sql")).read_text()


def connect(path: Union[str, Path]) -> sqlite3.Connection:
    """Open (creating if needed) an experiments database at ``path``."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(str(path), timeout=30, check_same_thread=False, isolation_level=None)
    con.execute("PRAGMA busy_timeout=30000")
    # SQLite does not apply the busy timeout to a journal-mode change while
    # another process is converting the same new file, so writers that start
    # together would fail with "database is locked". Retry within 30 s.
    deadline, delay = time.monotonic() + 30, 0.005
    while True:
        try:
            mode = con.execute("PRAGMA journal_mode=WAL").fetchone()[0]
            break
        except sqlite3.OperationalError as e:
            if "locked" not in str(e) or time.monotonic() > deadline:
                con.close()
                raise
            time.sleep(delay)
            delay = min(delay * 2, 0.2)
    if str(mode).lower() != "wal":
        # Network filesystems (e.g. Drive mounts) may not support WAL.
        warnings.warn(f"experiments database is in {mode} mode; concurrent writers will be slower", stacklevel=3)
    con.execute("PRAGMA synchronous=NORMAL")
    version = con.execute("PRAGMA user_version").fetchone()[0]
    if version == 0:
        con.executescript(_schema())
    elif version > SCHEMA_VERSION:
        con.close()
        raise RuntimeError(
            f"{path} uses experiment schema v{version}, newer than this kernelstudio (v{SCHEMA_VERSION}). Upgrade kernelstudio."
        )
    return con


def _git_info(cwd: Path) -> Dict[str, Any]:
    if not shutil.which("git"):
        return {}

    def run(*args: str) -> Optional[str]:
        try:
            r = subprocess.run(
                ["git", "-c", "core.fsmonitor=false", *args], cwd=cwd, capture_output=True, text=True, timeout=5,
                env={**os.environ, "GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0"},
            )
            return r.stdout.strip() if r.returncode == 0 else None
        except (OSError, subprocess.SubprocessError):
            return None

    commit = run("rev-parse", "HEAD")
    if not commit:
        return {}
    status = run("status", "--porcelain", "--untracked-files=no")
    return {
        "commit": commit,
        "branch": run("rev-parse", "--abbrev-ref", "HEAD"),
        "dirty": bool(status),
    }


def _environment() -> Dict[str, Any]:
    env: Dict[str, Any] = {
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "cpus": os.cpu_count(),
        "cuda_visible_devices": os.environ.get("CUDA_VISIBLE_DEVICES"),
        "provider": "kaggle" if Path("/kaggle/working").is_dir() else ("colab" if "google.colab" in sys.modules else None),
    }
    pkgs = {}
    for name in ("numpy", "torch", "jax", "tensorflow", "transformers", "scikit-learn", "kernelstudio"):
        try:
            from importlib.metadata import version

            pkgs[name] = version(name)
        except Exception:
            pass
    env["packages"] = pkgs
    return env


def _jsonable(v: Any) -> Any:
    try:
        json.dumps(v)
        return v
    except (TypeError, ValueError):
        return repr(v)


class Experiment:
    """A single tracked run of an experiment.

    Parameters
    ----------
    name:
        Experiment name; runs with the same name are grouped and comparable.
    run_name:
        Optional human-readable run name (defaults to a timestamp).
    params:
        Hyperparameters to record (any JSON-serializable mapping).
    tags:
        Free-form labels.
    data_dir:
        Override the database location (defaults to ``KERNELSTUDIO_DATA_DIR``).
    """

    def __init__(
        self,
        name: str,
        run_name: Optional[str] = None,
        params: Optional[Mapping[str, Any]] = None,
        tags: Optional[Mapping[str, Any]] = None,
        data_dir: Optional[Union[str, Path]] = None,
        capture_git: bool = True,
    ) -> None:
        if not name or not isinstance(name, str):
            raise ValueError("experiment name must be a non-empty string")
        self.name = name
        self.id = uuid.uuid4().hex
        self.run_name = run_name or time.strftime("run-%Y%m%d-%H%M%S")
        self.db_path = Path(data_dir) / "experiments.db" if data_dir else default_data_dir() / "experiments.db"
        self._lock = threading.Lock()
        self._buf: list = []
        self._step = 0
        self._last_flush = time.monotonic()
        self._finished = False
        self._warned: set = set()
        self._con = connect(self.db_path)
        now = time.time()
        with self._tx() as c:
            c.execute("INSERT OR IGNORE INTO experiments(name, created_at) VALUES (?, ?)", (name, now))
            exp_id = c.execute("SELECT id FROM experiments WHERE name = ?", (name,)).fetchone()[0]
            c.execute(
                "INSERT INTO runs(id, experiment_id, name, status, started_at, params, env, git, tags, pid, heartbeat) "
                "VALUES (?, ?, ?, 'running', ?, ?, ?, ?, ?, ?, ?)",
                (
                    self.id, exp_id, self.run_name, now,
                    json.dumps({k: _jsonable(v) for k, v in (params or {}).items()}),
                    json.dumps(_environment()),
                    json.dumps(_git_info(Path.cwd()) if capture_git else {}),
                    json.dumps({k: _jsonable(v) for k, v in (tags or {}).items()}),
                    os.getpid(), now,
                ),
            )
        _active.add(self)
        _ensure_flusher()

    # -- context manager -------------------------------------------------

    def __enter__(self) -> "Experiment":
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.finish("failed" if exc_type else "completed")

    def __repr__(self) -> str:
        return f"<Experiment {self.name!r} run={self.run_name!r} id={self.id[:8]}>"

    # -- logging ---------------------------------------------------------

    def _tx(self):
        con = self._con

        class _T:
            def __enter__(self_inner):
                con.execute("BEGIN IMMEDIATE")
                return con

            def __exit__(self_inner, et, e, tb):
                con.execute("ROLLBACK" if et else "COMMIT")

        return _T()

    def _require_open(self) -> None:
        if self._finished:
            raise RuntimeError("this run has finished; log before finish(), or create a new Experiment")

    def log(self, metrics: Mapping[str, Any], step: Optional[int] = None) -> None:
        """Record numeric metrics. ``step`` defaults to an auto-incrementing counter."""
        self._require_open()
        if step is None:
            self._step += 1
            step = self._step
        else:
            step = int(step)
            self._step = max(self._step, step)
        ts = time.time()
        rows = []
        for k, v in metrics.items():
            if isinstance(v, bool):
                v = float(v)
            try:
                f = float(v)
            except (TypeError, ValueError):
                self._warn_once(k, f"metric {k!r} is not numeric and was skipped")
                continue
            if not math.isfinite(f):
                self._warn_once(f"{k}:nf", f"metric {k!r} is NaN or infinite and was skipped")
                continue
            rows.append((self.id, str(k), step, f, ts))
        with self._lock:
            self._buf.extend(rows)
            due = len(self._buf) >= FLUSH_EVERY or time.monotonic() - self._last_flush >= FLUSH_SECONDS
        if due:
            self.flush()

    def log_params(self, params: Mapping[str, Any]) -> None:
        self._require_open()
        with self._lock, self._tx() as c:
            cur = json.loads(c.execute("SELECT params FROM runs WHERE id = ?", (self.id,)).fetchone()[0] or "{}")
            cur.update({k: _jsonable(v) for k, v in params.items()})
            c.execute("UPDATE runs SET params = ? WHERE id = ?", (json.dumps(cur), self.id))

    def log_artifact(
        self, path: Union[str, Path], kind: str = "artifact", name: Optional[str] = None,
        revision: Optional[str] = None, meta: Optional[Mapping[str, Any]] = None,
    ) -> None:
        """Reference a file (artifact or checkpoint). The file is not copied."""
        p = Path(path)
        size = p.stat().st_size if p.is_file() else None
        self._artifact(kind, name or p.name, str(p.resolve()), revision, size, meta)

    def log_model(self, name: str, revision: Optional[str] = None, uri: Optional[str] = None, **meta: Any) -> None:
        """Record which model (and revision) this run used, e.g. a Hugging Face repo id."""
        self._artifact("model", name, uri or f"hf://{name}", revision, None, meta)

    def log_dataset(self, name: str, revision: Optional[str] = None, uri: Optional[str] = None, **meta: Any) -> None:
        """Record which dataset (and revision) this run used."""
        self._artifact("dataset", name, uri or name, revision, None, meta)

    def _artifact(self, kind, name, uri, revision, size, meta) -> None:
        self._require_open()
        if kind not in ("artifact", "checkpoint", "model", "dataset"):
            raise ValueError("kind must be artifact, checkpoint, model or dataset")
        with self._lock, self._tx() as c:
            c.execute(
                "INSERT INTO artifacts(run_id, kind, name, uri, revision, size, meta, ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (self.id, kind, name, uri, revision, size, json.dumps({k: _jsonable(v) for k, v in (meta or {}).items()}), time.time()),
            )

    def flush(self) -> None:
        with self._lock:
            rows, self._buf = self._buf, []
            self._last_flush = time.monotonic()
            if self._finished and not rows:
                return
            with self._tx() as c:
                if rows:
                    c.executemany("INSERT INTO metrics(run_id, key, step, value, ts) VALUES (?, ?, ?, ?, ?)", rows)
                c.execute("UPDATE runs SET heartbeat = ? WHERE id = ?", (time.time(), self.id))

    def finish(self, status: str = "completed") -> None:
        """Flush buffered metrics and mark the run finished."""
        if self._finished:
            return
        if status not in ("completed", "failed", "killed"):
            raise ValueError("status must be completed, failed or killed")
        self.flush()
        with self._lock:
            self._finished = True
            with self._tx() as c:
                c.execute("UPDATE runs SET status = ?, finished_at = ?, heartbeat = ? WHERE id = ?", (status, time.time(), time.time(), self.id))
            self._con.close()
        _active.discard(self)

    def _warn_once(self, key: str, msg: str) -> None:
        if key not in self._warned:
            self._warned.add(key)
            warnings.warn(msg, stacklevel=3)


_active: "weakref.WeakSet[Experiment]" = weakref.WeakSet()
_flusher: Optional[threading.Thread] = None


def _ensure_flusher() -> None:
    global _flusher
    if _flusher and _flusher.is_alive():
        return

    def loop() -> None:
        while True:
            time.sleep(FLUSH_SECONDS)
            for run in list(_active):
                if run._buf and not run._finished:
                    try:
                        run.flush()
                    except Exception:
                        pass

    _flusher = threading.Thread(target=loop, name="kernelstudio-experiments", daemon=True)
    _flusher.start()


@atexit.register
def _finish_all() -> None:
    for run in list(_active):
        try:
            run.finish("completed")
        except Exception:
            pass
