"""Python ecosystem adapters, run by the Rust runtime as subprocesses.

Invocation: ``python -m kernelstudio.adapters <adapter> <op>`` with a JSON
object on stdin. Output: JSON lines on stdout, ``{"type": "progress", ...}``
while working and exactly one final ``{"type": "result", "data": ...}`` or
``{"type": "error", "code": ..., "message": ..., "hint": ...}``.

Adapters never execute downloaded code: no ``trust_remote_code``, no
pickle loading, no dataset loading scripts.
"""

from __future__ import annotations

import json
import os
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable, Optional

_out_lock = threading.Lock()


class AdapterError(Exception):
    def __init__(self, code: str, message: str, hint: Optional[str] = None):
        super().__init__(message)
        self.code, self.message, self.hint = code, message, hint


def emit(obj: dict) -> None:
    line = json.dumps(obj, default=str, separators=(",", ":"))
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


def progress(**kw: Any) -> None:
    emit({"type": "progress", **kw})


def require(module: str, pip: str, extra: str):
    try:
        return __import__(module, fromlist=["_"])
    except ImportError:
        raise AdapterError("missing_dependency", f"{pip} is not installed", install_hint(extra)) from None


def install_hint(extra: str, version=sys.version_info) -> str:
    """How to get an optional feature. The extras add nothing before Python
    3.11: there, the newest dependency releases that install have unfixed
    security advisories (docs/SECURITY_AUDIT.md)."""
    if tuple(version[:2]) < (3, 11):
        return (f"This feature needs a Python 3.11 or newer kernel (this one is {version[0]}.{version[1]}): on older "
                "Pythons its dependencies have security advisories with no fixed release. "
                f"In a 3.11+ kernel run: pip install 'kernelstudio[{extra}]'")
    return f"Install it with: pip install 'kernelstudio[{extra}]'"


def dir_size(p: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(p):
        for f in files:
            try:
                total += os.lstat(os.path.join(root, f)).st_size
            except OSError:
                pass
    return total


class SizeWatcher:
    """Report download progress by watching a directory grow."""

    def __init__(self, path: Callable[[], Optional[Path]], total: Optional[int], interval: float = 1.0):
        self.path, self.total, self.interval = path, total, interval
        self._stop = threading.Event()
        self._base: Optional[int] = None
        self._t = threading.Thread(target=self._run, daemon=True)

    def __enter__(self):
        self._t.start()
        return self

    def __exit__(self, *exc):
        self._stop.set()
        self._t.join(timeout=2)

    def _run(self) -> None:
        start = time.monotonic()
        while not self._stop.wait(self.interval):
            p = self.path()
            if p is None or not p.exists():
                continue
            size = dir_size(p)
            if self._base is None:
                self._base = 0 if time.monotonic() - start < 2 else size
            done = max(0, size - self._base)
            progress(bytes=done, total=self.total, elapsed=round(time.monotonic() - start, 1))
