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
#: Exchange mode: how long the reply to a frame waits for the runtime to
#: answer what the frame asked. A reply that misses it costs a round trip.
REPLY_WAIT = 0.1
#: Exchange mode: notes that the runtime normally answers with output (the
#: echo of what was typed), so their frame's reply waits for it as well.
ECHOED_NOTES = ("term.input",)
#: Exchange mode: after that output starts, the reply also takes what follows
#: within this time of the piece before it (the echoed line, then what the
#: command prints), up to REPLY_WAIT in all.
REPLY_SETTLE = 0.025
#: Exchange mode: wake the browser again when no frame came this long after
#: the last wake-up and output is still arriving.
WAKE_AGAIN = 2.0
#: Exchange mode: events that wait for the browser's next frame instead of
#: waking it. Resource samples are periodic and file-change notices follow
#: whatever a background process writes, so waking for them would make an
#: open but idle page send frames for as long as it stays open.
QUIET_EVENTS = frozenset({"res.sample", "fs.changed"})
#: Events the runtime sends on a timer. With no page to show them they would
#: still be kernel output every few seconds, and a kernel that keeps producing
#: output never looks idle to the Jupyter server: its idle-kernel cull would
#: never stop a kernel whose page was closed, nor would JupyterHub's idle
#: culler stop that server, since a server reports its kernels' activity.
#: They are forwarded only while a page was heard from in the last AWAY_AFTER
#: seconds, or a notebook cell is running: a busy kernel is in use, and a
#: kernel without subshells cannot hear the page until the cell ends.
PERIODIC_EVENTS = frozenset({"res.sample"})
AWAY_AFTER = 120.0


def _event(pkt: proto.Packet) -> Optional[str]:
    """The name of the event a packet carries; None for anything else.

    A failed reply also has "e": there it is the error, an object.
    """
    name = pkt.msg.get("e")
    return name if pkt.msg.get("t") == "evt" and isinstance(name, str) else None


class IDEWidget(anywidget.AnyWidget):
    _esm = STATIC / "index.js"
    _css = STATIC / "index.css"

    #: Session description shown by the frontend (roots, features, provider).
    info = traitlets.Dict().tag(sync=True)
    #: Height of the IDE in the output cell, in CSS pixels.
    height = traitlets.Int(760, min=360, max=4000).tag(sync=True)
    #: Unique id of this IDE session (changes on restart).
    session = traitlets.Unicode("").tag(sync=True)
    #: Id of this widget's comm. The frontend finds its own comm in the host's
    #: widget manager with it (frontend/src/lib/subshell.ts).
    comm_id = traitlets.Unicode("").tag(sync=True)

    def __init__(self, **kwargs) -> None:
        super().__init__(**kwargs)
        self.comm_id = self.model_id


class Relay:
    """Moves messages between one widget (possibly shown in several output
    cells) and the runtime. Only the most recently attached view is active."""

    def __init__(self, studio: "Studio", widget: IDEWidget, *, pull: bool = False, exchange: bool = False) -> None:
        self.studio = studio
        self.widget = widget
        self.active_view: Optional[str] = None
        self._q = deque()
        self._queued_bytes = 0
        self._cv = threading.Condition()
        self._stop = False
        self._pull = pull
        #: A pull transport on which every frame from the browser is answered
        #: with the output that is ready, and one frame travels at a time
        #: (Kaggle's stock widgets). The widget has `poke()`.
        self._exchange = pull and exchange
        #: Packets ever queued; _answer waits for new ones.
        self._queued = 0
        #: A frame is being answered: its reply takes the output queued until
        #: _drain collects it, so that needs no wake-up.
        self._serving = False
        #: When the browser was last woken; 0 once it fetched the output.
        self._woken = 0.0
        #: Context of the latest browser message; see _send_batch.
        self._reply_context: Optional[contextvars.Context] = None
        #: When a page last sent anything, and whether a notebook cell is
        #: running; see PERIODIC_EVENTS.
        self._heard = time.monotonic()
        self._cell_running = False
        self._unwatch_cells = self._watch_cells()
        #: Message counts, for diagnostics (frontend_status, feasibility checks).
        self.stats = {"confirmed": False, "hello": 0, "from_frontend": 0, "batches_to_frontend": 0, "to_frontend": 0}
        if self._exchange:
            self.stats.update(pulls=0, woken_pulls=0)
        widget.on_msg(self._on_frontend)
        # Colab only delivered custom replies inside a live comm callback.
        if not pull:
            threading.Thread(target=self._pump, name="kernelstudio-relay", daemon=True).start()

    def _watch_cells(self) -> Callable[[], None]:
        """Keeps _cell_running current; returns what stops doing so."""
        try:
            from IPython import get_ipython

            events = get_ipython().events
        except Exception:
            return lambda: None  # not in a notebook: only what the page says counts

        def started(*_) -> None:
            self._cell_running = True

        def finished(*_) -> None:
            self._cell_running = False

        events.register("pre_run_cell", started)
        events.register("post_run_cell", finished)
        # The IDE is launched from a cell: that one is running now.
        self._cell_running = True

        def unwatch() -> None:
            for name, fn in (("pre_run_cell", started), ("post_run_cell", finished)):
                try:
                    events.unregister(name, fn)
                except ValueError:
                    pass

        return unwatch

    # -- runtime -> browser ------------------------------------------------

    def from_runtime(self, pkt: proto.Packet) -> None:
        if (_event(pkt) in PERIODIC_EVENTS and not self._cell_running
                and time.monotonic() - self._heard > AWAY_AFTER):
            return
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
            self._queued += 1
            self._cv.notify_all()
            # Exchange mode: output only travels in the reply to a frame. With
            # no frame being answered, ask the browser for one: once, until it
            # has fetched the output or WAKE_AGAIN has passed.
            now = time.monotonic()
            wake = (self._exchange and not self._serving and _event(pkt) not in QUIET_EVENTS
                    and (not self._woken or now - self._woken > WAKE_AGAIN))
            if wake:
                self._woken = now
        if wake:
            self._wake()

    def _wake(self) -> None:
        ctx = self._reply_context  # as in _send_batch
        try:
            if ctx is None:
                self.widget.poke()
            else:
                ctx.copy().run(self.widget.poke)
        except Exception:
            pass  # widget closed or kernel shutting down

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
            # Exchange mode. From here on output is no longer covered by the
            # reply being written: what arrives now wakes the browser, and so
            # does what did not fit into this reply.
            self._serving = False
            more = self._exchange and bool(self._q)
            self._woken = time.monotonic() if more else 0.0
            self._cv.notify_all()
        self._send_batch(batch)
        if more:
            self._wake()

    def _answer(self, msgs: list, since: int) -> None:
        """Exchange mode: reply to a frame with what the runtime has to say.

        The reply is the browser's only way to hear from the runtime before
        its next frame, a round trip later. So wait, briefly, until the
        runtime has answered every request of the frame, and until output
        has come and paused if the frame carried typed input, then return all
        that is queued. A frame that asks nothing is answered at once."""
        notes = [m for m in msgs if isinstance(m, dict)]
        asked = {m["id"] for m in notes if m.get("t") == "req" and proto.valid_id(m.get("id"))}
        echo = any(m.get("t") == "note" and m.get("m") in ECHOED_NOTES for m in notes)

        def ready() -> bool:
            if self._stop:
                return True
            if echo and self._queued == since:
                return False
            return asked <= {p.msg.get("id") for p, _ in self._q if p.msg.get("t") == "res"}

        if asked or echo:
            deadline = time.monotonic() + REPLY_WAIT
            with self._cv:
                settling = self._cv.wait_for(ready, REPLY_WAIT) and echo
                while settling and not self._stop:
                    seen = self._queued
                    left = min(REPLY_SETTLE, deadline - time.monotonic())
                    settling = left > 0 and self._cv.wait_for(lambda: self._stop or self._queued != seen, left)
        self._drain()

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
                self._woken = 0.0

    def stop(self) -> None:
        with self._cv:
            self._stop = True
            self._q.clear()
            self._queued_bytes = 0
            self._cv.notify_all()
        self._unwatch_cells()

    # -- browser -> runtime ------------------------------------------------

    def _on_frontend(self, _widget, content, buffers) -> None:
        if self._stop or not isinstance(content, dict):
            return
        kind = content.get("k")
        view = content.get("view")
        if not (isinstance(view, str) and 0 < len(view) <= 64):
            return
        self._reply_context = contextvars.copy_context()
        self._heard = time.monotonic()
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
                else:
                    # How often a page that is on screen and has nothing else
                    # to send says so ({"k": "present"}); see PERIODIC_EVENTS.
                    # A pull transport's page is heard when it fetches output.
                    welcome["present_ms"] = int(AWAY_AFTER * 1000 / 3)
                if self._exchange:
                    welcome["exchange"] = True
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
            if self._exchange:
                self.stats["pulls"] += 1
                # The browser says when a wake-up made it ask: evidence that
                # this notebook delivers kernel-initiated widget updates.
                self.stats["woken_pulls"] += content.get("woken") is True
            self._drain()
        elif kind == "batch":
            msgs = content.get("msgs")
            if not isinstance(msgs, list):
                return
            if not self._exchange:
                for m in msgs:
                    self._forward(m, buffers)
                return
            since = self._queued
            self._serving = True
            try:
                for m in msgs:
                    self._forward(m, buffers)
                self._answer(msgs, since)
            finally:
                self._serving = False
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
