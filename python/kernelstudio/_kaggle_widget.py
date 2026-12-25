"""Kaggle's stock widget manager has no anywidget registration.

Use private standard controls inside one output. The browser serializes
requests, and Python returns at most one reply per callback. Only the
existing Relay can forward requests to the runtime.

A frame from the browser is ``[seq, message, buffers]`` in the hidden text
control; the reply is ``[seq, message or null, buffers]`` in the first hidden
label. A frame may carry a fourth element, ``[seq, queue_ms, round_trip_ms]``:
how long an earlier frame waited in the browser and how long its reply took.
With the time Python spent on that frame, ``timing()`` says where a frame's
time goes. A third label is a counter that Python raises when output is
waiting and no reply is being written; the browser answers with a frame.
"""
from __future__ import annotations

import base64
import json
import time
from collections import deque
from pathlib import Path

import ipywidgets as widgets
from IPython.display import Javascript

from ._protocol import MAX_FRAME_LEN
from ._widget import MAX_BATCH_MSGS, STATIC

MAX_WIRE = MAX_FRAME_LEN * 2
#: Frames whose times `timing()` summarizes.
TIMING_SAMPLES = 2000
#: A time the browser reports above this (ten minutes) is not a measurement.
MAX_TIMING_MS = 600_000


def _summary(samples) -> dict:
    s = sorted(samples)
    return {"p50": round(s[len(s) // 2], 1), "p95": round(s[min(len(s) - 1, int(len(s) * 0.95))], 1), "max": round(s[-1], 1)}


def _plain(text: str) -> str:
    r"""JSON that a label shows as it is. Labels typeset TeX: they take ``$``,
    ``\(``, ``\[`` and ``\ref{`` for formulas and make one backslash of two,
    and what is left cannot be parsed."""
    return text.replace("\\\\", "\\u005c").replace("\\r", "\\u000d").replace("$", "\\u0024")


class KaggleWidget:
    def __init__(self, info, height, *, module=None):
        self._info = info
        self._handler = None
        self._reply = None
        self._frames = 0
        self._wakes = 0
        #: Milliseconds Python spent on a frame, until the browser reports its round trip.
        self._handled = {}
        self._timing = {k: deque(maxlen=TIMING_SAMPLES) for k in ("queue_ms", "round_trip_ms", "kernel_ms", "link_ms")}
        self.input = widgets.Text(layout=widgets.Layout(display="none")).add_class("ks-in")
        self.output = widgets.Label(layout=widgets.Layout(display="none")).add_class("ks-out")
        self.status = widgets.Label(layout=widgets.Layout(display="none")).add_class("ks-status")
        self.wake = widgets.Label(layout=widgets.Layout(display="none")).add_class("ks-wake")
        # Widgets have a margin; with it, a full-width output is wider than its
        # box and the box scrolls sideways.
        surface = widgets.Output(layout=widgets.Layout(width="100%", margin="0"))
        self.box = widgets.VBox([self.input, self.output, self.status, self.wake, surface],
                                layout=widgets.Layout(width="100%")).add_class("ks-kaggle")
        script = Path(__file__).with_name("_kaggle.js").read_text(encoding="utf-8")
        config = {
            "js": module if module is not None else (STATIC / "index.js").read_text(encoding="utf-8"),
            "css": "" if module is not None else (STATIC / "index.css").read_text(encoding="utf-8"),
            "height": height, "limit": MAX_WIRE,
        }
        surface.append_display_data(Javascript(script.replace("/*CONFIG*/", json.dumps(config).replace("<", "\\u003c"))))
        self.input.observe(self._receive, names="value")

    @property
    def info(self):
        return self._info

    @info.setter
    def info(self, value):
        self._info = value
        self.status.value = "closed" if not value.get("alive") else value["session"]

    def on_msg(self, handler):
        self._handler = handler

    def send(self, content, buffers=()):
        self._reply = (content, [base64.b64encode(b).decode("ascii") for b in buffers])

    def poke(self):
        """Tell the browser that output is waiting. It answers with a frame,
        whose reply carries the output. Safe to call from any thread."""
        self._wakes += 1
        self.wake.value = str(self._wakes)

    def timing(self) -> dict:
        """Where a frame's time goes: p50, p95 and max in milliseconds.

        ``queue_ms``: waiting in the browser behind the frame before it.
        ``round_trip_ms``: from the browser sending it until its reply arrived.
        ``kernel_ms``: the part of that spent in Python and the runtime.
        ``link_ms``: the rest, the notebook's own widget link in both directions.
        ``frames`` counts the frames received, ``wakes`` the wake-ups sent.
        """
        out = {"frames": self._frames, "wakes": self._wakes}
        for name, samples in self._timing.items():
            if samples:
                out[name] = _summary(samples)
        return out

    def _record(self, timing) -> None:
        # From the browser, so untrusted: [frame, ms in its queue, ms until its reply].
        if not (isinstance(timing, list) and len(timing) == 3 and type(timing[0]) is int
                and all(type(t) in (int, float) and 0 <= t <= MAX_TIMING_MS for t in timing[1:])):
            return
        seq, queue, trip = timing
        self._timing["queue_ms"].append(queue)
        self._timing["round_trip_ms"].append(trip)
        kernel = self._handled.pop(seq, None)
        if kernel is not None:
            self._timing["kernel_ms"].append(kernel)
            self._timing["link_ms"].append(max(0.0, trip - kernel))

    def _receive(self, change):
        raw = change["new"]
        if not raw:
            self.output.value = ""
            return
        if self._handler is None or len(raw) > MAX_WIRE:
            return
        try:
            frame = json.loads(raw)
            if not isinstance(frame, list) or len(frame) not in (3, 4):
                return
            seq, msg, data = frame[:3]
            if type(seq) is not int or not isinstance(msg, dict) or not isinstance(data, list):
                return
            if len(data) > MAX_BATCH_MSGS or not all(isinstance(b, str) for b in data):
                return
            buffers = [base64.b64decode(b, validate=True) for b in data]
        except (ValueError, RecursionError):
            return
        started = time.perf_counter()
        self._frames += 1
        if len(frame) == 4:
            self._record(frame[3])
        self._reply = (None, [])
        try:
            self._handler(self, msg, buffers)
            self.output.value = _plain(json.dumps([seq, *self._reply], separators=(",", ":")))
        finally:
            self._reply = None
            self._handled[seq] = (time.perf_counter() - started) * 1000
            while len(self._handled) > 64:
                del self._handled[next(iter(self._handled))]

    def close(self):
        self._handler = None
        self.input.unobserve(self._receive, names="value")
        self.input.value = self.output.value = ""
        self.status.value = "closed"
        for child in self.box.children:
            child.close()
        self.box.close()
