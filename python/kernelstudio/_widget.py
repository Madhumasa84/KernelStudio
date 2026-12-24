"""The notebook widget and the relay between it and the runtime.

Transport: one anywidget (Jupyter comm) per IDE. The browser sends batches
of protocol messages as custom widget messages; binary payloads travel as
comm buffers, never base64. Runtime messages are batched on a background
thread (at most every ~16 ms) so a busy terminal costs a handful of comm
messages per second instead of thousands.

Only ``req`` and ``note`` messages are accepted from the browser, with
validated ids and method names, and ids in the ``py:`` namespace (reserved
for Python's own requests) are refused. Everything else is the runtime's
job to authorize.
"""

from __future__ import annotations

import contextvars
import json
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import TYPE_CHECKING, Callable, List, Optional

import anywidget
import traitlets

from . import _protocol as proto

if TYPE_CHECKING:
    from ._studio import Studio

STATIC = Path(__file__).parent / "static"
BATCH_DELAY = 0.016
MAX_BATCH_MSGS = 256
MAX_BATCH_BYTES = 4 * 1024 * 1024


class IDEWidget(anywidget.AnyWidget):
    _esm = STATIC / "index.js"
    _css = STATIC / "index.css"

    #: Session description shown by the frontend (roots, features, provider).
    info = traitlets.Dict().tag(sync=True)
    #: Height of the IDE in the output cell, in CSS pixels.
    height = traitlets.Int(760, min=360, max=4000).tag(sync=True)
    #: Unique id of this IDE session (changes on restart).
    session = traitlets.Unicode("").tag(sync=True)


class Relay:
    """Moves messages between one widget (possibly shown in several output
    cells) and the runtime. Only the most recently attached view is active."""

    def __init__(self, studio: "Studio", widget: IDEWidget, *, pull: bool = False) -> None:
        self.studio = studio
        self.widget = widget
        self.active_view: Optional[str] = None
        self._q = deque()
        self._queued_bytes = 0
        self._cv = threading.Condition()
        self._stop = False
        self._pull = pull
        #: Context of the latest browser message; see _send_batch.
        self._reply_context: Optional[contextvars.Context] = None
        #: Message counts, for diagnostics (frontend_status, feasibility checks).
        self.stats = {"confirmed": False, "hello": 0, "from_frontend": 0, "batches_to_frontend": 0, "to_frontend": 0}
        widget.on_msg(self._on_frontend)
        # Colab only delivered custom replies inside a live comm callback.
        if not pull:
            threading.Thread(target=self._pump, name="kernelstudio-relay", daemon=True).start()

    # -- runtime -> browser ------------------------------------------------

    def from_runtime(self, pkt: proto.Packet) -> None:
        # Backpressure reaches the runtime pipe if the comm stops draining.
        size = len(pkt.attachment) + len(json.dumps(pkt.msg, ensure_ascii=False).encode())
        with self._cv:
            # A disconnected pull client must never block the runtime reader
            # (which also resolves Python calls). Fail closed on overflow.
            if self._pull and self._q and (
                len(self._q) >= 2 * MAX_BATCH_MSGS or self._queued_bytes + size > 2 * MAX_BATCH_BYTES
            ):
                self.release()
            if self._pull and self.active_view is None:
                return
            self._cv.wait_for(lambda: self._stop or not self._q or (
                len(self._q) < 2 * MAX_BATCH_MSGS
                and self._queued_bytes + size <= 2 * MAX_BATCH_BYTES
            ))
            if self._stop:
                return
            self._q.append((pkt, size))
            self._queued_bytes += size
            self._cv.notify_all()

    def _pump(self) -> None:
        last = 0.0
        while True:
            with self._cv:
                while not self._q and not self._stop:
                    self._cv.wait()
                if self._stop:
                    return
            # Sparse traffic (a keystroke echo) goes out at once; under load
            # batches are spaced BATCH_DELAY apart, which bounds the comm
            # message rate (Jupyter servers drop iopub messages beyond a limit).
            wait = last + BATCH_DELAY - time.monotonic()
            if wait > 0:
                time.sleep(wait)
            self._drain()
            last = time.monotonic()

    def _drain(self) -> None:
        with self._cv:
            batch, size = [], 0
            if self._stop:
                return
            while self._q and len(batch) < MAX_BATCH_MSGS:
                if batch and size + self._q[0][1] > MAX_BATCH_BYTES:
                    break
                p, n = self._q.popleft()
                batch.append(p)
                size += n
            self._queued_bytes -= size
            self._cv.notify_all()
        self._send_batch(batch)

    def _send_batch(self, batch: List[proto.Packet]) -> None:
        msgs, buffers = [], []
        for p in batch:
            m = dict(p.msg)
            if p.attachment:
                m["a"] = len(buffers)
                buffers.append(p.attachment)
            msgs.append(m)
        content = {"k": "batch", "view": self.active_view, "msgs": msgs}
        # ipykernel 7.4 routes a widget's incoming messages to the subshell of
        # the request that was current when the widget last sent. The pump
        # thread has no request of its own, so ipykernel falls back to the
        # latest shell request, which during a busy cell is that cell: browser
        # input would then wait for the cell to finish. Sending from the
        # context of the browser message being served keeps the widget's
        # subshell. Older kernels ignore the context.
        ctx = self._reply_context
        try:
            if ctx is None:
                self.widget.send(content, buffers=buffers)
            else:
                ctx.copy().run(self.widget.send, content, buffers=buffers)
            self.stats["batches_to_frontend"] += 1
            self.stats["to_frontend"] += len(msgs)
        except Exception:
            pass  # widget closed or kernel shutting down

    def release(self) -> None:
        """Let the next view that says hello take the session (the IDE is
        being displayed again, so the current view's output is going away)."""
        with self._cv:
            self.active_view = None
            self.stats["confirmed"] = False
            if self._pull:
                self._q.clear()
                self._queued_bytes = 0

    def stop(self) -> None:
        with self._cv:
            self._stop = True
            self._q.clear()
            self._queued_bytes = 0
            self._cv.notify_all()

    # -- browser -> runtime ------------------------------------------------

    def _on_frontend(self, _widget, content, buffers) -> None:
        if self._stop or not isinstance(content, dict):
            return
        kind = content.get("k")
        view = content.get("view")
        if not (isinstance(view, str) and 0 < len(view) <= 64):
            return
        self._reply_context = contextvars.copy_context()
        if kind == "hello" or kind == "takeover":
            self.stats["hello"] += 1
            # Who holds the session: an explicit takeover ("Use it here"), a
            # view the user is looking at, or any view when nobody holds it.
            # So a background tab re-rendering the same output cell does not
            # take the session from the tab where the user ran the cell.
            if kind == "takeover" or content.get("focused") is True or self.active_view is None:
                if self.active_view != view:
                    self.release()
                self.active_view = view
            if self.active_view == view:
                welcome = {"k": "welcome", "view": view, "info": self.studio.frontend_info()}
                if self._pull:
                    welcome["pull"] = True
                self.widget.send(welcome)
            else:
                self.widget.send({"k": "inactive", "view": view})
            return
        if view != self.active_view:
            # A stale output cell: tell it another view owns the session.
            self.widget.send({"k": "inactive", "view": view})
            return
        if kind == "received":
            self.stats["confirmed"] = True
        elif kind == "pull" and self._pull:
            self._drain()
        elif kind == "batch":
            msgs = content.get("msgs")
            if not isinstance(msgs, list):
                return
            for m in msgs:
                self._forward(m, buffers)
        elif kind == "restart":
            threading.Thread(target=self.studio.restart, daemon=True).start()
        elif kind == "close":
            threading.Thread(target=self.studio.close, daemon=True).start()

    def _forward(self, m, buffers) -> None:
        if not isinstance(m, dict) or m.get("t") not in ("req", "note"):
            return
        method = m.get("m")
        if not proto.valid_method(method):
            return
        params = m.get("p", {})
        if not isinstance(params, dict):
            return
        att = b""
        if "a" in m:
            a = m["a"]
            if type(a) is not int or not buffers or not 0 <= a < len(buffers):
                return
            att = buffers[a]
        if m["t"] == "req":
            rid = m.get("id")
            if not proto.valid_id(rid) or rid.startswith("py:"):
                return
            msg = {"t": "req", "id": rid, "m": method, "p": params}
        else:
            msg = {"t": "note", "m": method, "p": params}
        self.stats["from_frontend"] += 1
        rt = self.studio.runtime
        try:
            if rt is None or not rt.alive:
                raise BrokenPipeError
            rt.send_raw(msg, att)
        except (BrokenPipeError, OSError, proto.ProtocolError) as e:
            if m["t"] == "req":
                code = "too_large" if isinstance(e, proto.ProtocolError) else "unavailable"
                self.from_runtime(proto.Packet({
                    "t": "res", "id": msg["id"], "ok": False,
                    "e": {"code": code, "message": str(e) or "runtime is not running", "hint": "Restart the IDE runtime."},
                }))


def new_session_id() -> str:
    return uuid.uuid4().hex[:12]


Callback = Callable[[proto.Packet], None]
