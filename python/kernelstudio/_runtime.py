"""Start, talk to and stop the Rust runtime process.

The runtime is a child process connected by two private pipes (its stdin and
stdout). Nothing listens on a network port. The runtime exits when the pipe
closes, so a crashed or restarted notebook kernel never leaves it behind.
"""

from __future__ import annotations

import atexit
import collections
import itertools
import os
import shutil
import subprocess
import sys
import sysconfig
import threading
import weakref
from pathlib import Path
from typing import Any, Callable, Optional

from . import _protocol as proto
from ._version import __version__

BINARY = "kernelstudio-runtime"


class RuntimeError_(Exception):
    """A request to the runtime failed. ``code`` is the protocol error code."""

    def __init__(self, code: str, message: str, hint: Optional[str] = None, details: Any = None):
        super().__init__(message if not hint else f"{message}\nHint: {hint}")
        self.code = code
        self.hint = hint
        self.details = details


def find_binary() -> Path:
    """Locate the runtime executable installed with this package."""
    env = os.environ.get("KERNELSTUDIO_RUNTIME")
    if env:
        return Path(env)
    candidates = []
    for scheme in (None, f"{os.name}_user"):
        try:
            p = sysconfig.get_path("scripts", scheme) if scheme else sysconfig.get_path("scripts")
        except KeyError:
            continue
        if p:
            candidates.append(Path(p) / BINARY)
    candidates.append(Path(sys.executable).parent / BINARY)
    for c in candidates:
        if c.is_file() and os.access(c, os.X_OK):
            return c
    found = shutil.which(BINARY)
    if found:
        return Path(found)
    raise FileNotFoundError(
        f"{BINARY} was not found. Reinstall with `pip install --force-reinstall kernelstudio`. "
        "KernelStudio ships prebuilt runtimes for Linux x86_64 and aarch64 only."
    )


class Runtime:
    """One runtime process and its protocol session."""

    def __init__(self, config: dict, on_message: Optional[Callable[[proto.Packet], None]] = None):
        self.config = config
        self.on_message = on_message
        self.welcome: Optional[dict] = None
        self.stderr_tail: collections.deque = collections.deque(maxlen=200)
        self._proc: Optional[subprocess.Popen] = None
        self._write_lock = threading.Lock()
        self._waiters: dict = {}
        self._waiters_lock = threading.Lock()
        self._ids = itertools.count(1)
        self._welcome_evt = threading.Event()
        self._closed = threading.Event()
        self.exit_code: Optional[int] = None

    # -- lifecycle -------------------------------------------------------

    def start(self, timeout: float = 20.0, extra_env: Optional[dict] = None) -> dict:
        binary = find_binary()
        env = dict(os.environ)
        for k, v in (extra_env or {}).items():
            env.setdefault(k, v)
        env["KS_PARENT_PID"] = str(os.getpid())
        env["RUST_BACKTRACE"] = env.get("RUST_BACKTRACE", "1")
        self._proc = subprocess.Popen(
            [str(binary)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            env=env,
            start_new_session=True,
            close_fds=True,
            bufsize=0,
        )
        threading.Thread(target=self._read_loop, name="ks-runtime-reader", daemon=True).start()
        threading.Thread(target=self._stderr_loop, name="ks-runtime-stderr", daemon=True).start()
        self._send({"t": "hello", "protocol": proto.PROTOCOL_VERSION, "client": f"kernelstudio-python {__version__}", "config": self.config})
        if not self._welcome_evt.wait(timeout):
            self.close(timeout=1)
            raise TimeoutError(f"runtime did not start within {timeout}s.\n{self.log_tail()}")
        if self.welcome is None:
            raise OSError(f"runtime exited during startup (code {self.exit_code}).\n{self.log_tail()}")
        _live.add(self)
        return self.welcome

    @property
    def alive(self) -> bool:
        return self._proc is not None and self._proc.poll() is None and not self._closed.is_set()

    @property
    def pid(self) -> Optional[int]:
        return self._proc.pid if self._proc else None

    def log_tail(self, n: int = 20) -> str:
        return "\n".join(list(self.stderr_tail)[-n:])

    def close(self, timeout: float = 5.0) -> Optional[int]:
        """Ask the runtime to stop its processes and exit; escalate if needed."""
        p = self._proc
        if p is None:
            return None
        if p.poll() is None:
            try:
                self.request("session.shutdown", {}, timeout=min(timeout, 3.0))
            except Exception:
                pass
            try:
                if p.stdin:
                    p.stdin.close()
            except OSError:
                pass
            try:
                p.wait(timeout)
            except subprocess.TimeoutExpired:
                p.terminate()
                try:
                    p.wait(2)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait(2)
        self.exit_code = p.returncode
        self._closed.set()
        _live.discard(self)
        self._fail_waiters("runtime stopped")
        return self.exit_code

    # -- messaging -------------------------------------------------------

    def _send(self, msg: dict, attachment: bytes = b"") -> None:
        frame = proto.encode(msg, attachment)
        p = self._proc
        if p is None or p.stdin is None:
            raise BrokenPipeError("runtime is not running")
        with self._write_lock:
            p.stdin.write(frame)

    def send_raw(self, msg: dict, attachment: bytes = b"") -> None:
        """Forward a frontend message (req or note) to the runtime."""
        self._send(msg, attachment)

    def request(self, method: str, params: Optional[dict] = None, attachment: bytes = b"", timeout: float = 60.0) -> Any:
        """Synchronous request from Python code (ids are prefixed ``py:``)."""
        rid = f"py:{next(self._ids)}"
        evt = threading.Event()
        slot: dict = {}
        with self._waiters_lock:
            self._waiters[rid] = (evt, slot)
        try:
            self._send({"t": "req", "id": rid, "m": method, "p": params or {}}, attachment)
            if not evt.wait(timeout):
                raise TimeoutError(f"{method} did not answer within {timeout}s")
        finally:
            with self._waiters_lock:
                self._waiters.pop(rid, None)
        msg = slot.get("msg")
        if msg is None:
            raise OSError(slot.get("error", "runtime stopped"))
        if msg.get("ok"):
            return msg.get("r")
        e = msg.get("e") or {}
        raise RuntimeError_(e.get("code", "internal"), e.get("message", "request failed"), e.get("hint"), e.get("details"))

    def _fail_waiters(self, why: str) -> None:
        with self._waiters_lock:
            waiters = list(self._waiters.values())
        for evt, slot in waiters:
            slot["error"] = why
            evt.set()

    def _read_loop(self) -> None:
        p = self._proc
        dec = proto.Decoder()
        try:
            while True:
                chunk = p.stdout.read1(65536) if hasattr(p.stdout, "read1") else p.stdout.read(65536)
                if not chunk:
                    break
                for pkt in dec.feed(chunk):
                    self._dispatch(pkt)
        except proto.ProtocolError as e:
            self.stderr_tail.append(f"[kernelstudio] protocol error from runtime: {e}")
        except Exception as e:  # keep the reader alive problems visible
            self.stderr_tail.append(f"[kernelstudio] reader stopped: {e!r}")
        finally:
            try:
                self.exit_code = p.wait(timeout=5)
            except Exception:
                pass
            self._closed.set()
            self._welcome_evt.set()
            self._fail_waiters("runtime exited")
            if self.on_message:
                try:
                    self.on_message(proto.Packet({"t": "evt", "e": "session.closed", "p": {"code": self.exit_code, "log": self.log_tail()}}))
                except Exception:
                    pass

    def _dispatch(self, pkt: proto.Packet) -> None:
        m = pkt.msg
        t = m.get("t")
        if t == "welcome":
            self.welcome = m
            self._welcome_evt.set()
            return
        if t == "res" and str(m.get("id", "")).startswith("py:"):
            with self._waiters_lock:
                w = self._waiters.get(m["id"])
            if w:
                w[1]["msg"] = m
                w[1]["attachment"] = pkt.attachment
                w[0].set()
            return
        if self.on_message:
            self.on_message(pkt)

    def _stderr_loop(self) -> None:
        for line in iter(self._proc.stderr.readline, b""):
            self.stderr_tail.append(line.decode(errors="replace").rstrip())


_live: "weakref.WeakSet[Runtime]" = weakref.WeakSet()


@atexit.register
def _close_all() -> None:
    for r in list(_live):
        try:
            r.close(timeout=2)
        except Exception:
            pass
