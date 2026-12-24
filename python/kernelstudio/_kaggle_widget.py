"""Kaggle's stock widget manager has no anywidget registration.

Use a private pair of standard controls inside one output. The browser
serializes requests, and Python returns at most one reply per callback.
Only the existing Relay can forward requests to the runtime.
"""
from __future__ import annotations

import base64
import json
from pathlib import Path

import ipywidgets as widgets
from IPython.display import Javascript

from ._protocol import MAX_FRAME_LEN
from ._widget import MAX_BATCH_MSGS, STATIC

MAX_WIRE = MAX_FRAME_LEN * 2


class KaggleWidget:
    def __init__(self, info, height, *, module=None):
        self._info = info
        self._handler = None
        self._reply = None
        self.input = widgets.Text(layout=widgets.Layout(display="none")).add_class("ks-in")
        self.output = widgets.Label(layout=widgets.Layout(display="none")).add_class("ks-out")
        self.status = widgets.Label(layout=widgets.Layout(display="none")).add_class("ks-status")
        surface = widgets.Output(layout=widgets.Layout(width="100%"))
        self.box = widgets.VBox([self.input, self.output, self.status, surface],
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

    def _receive(self, change):
        raw = change["new"]
        if not raw:
            self.output.value = ""
            return
        if self._handler is None or len(raw) > MAX_WIRE:
            return
        try:
            frame = json.loads(raw)
            if not isinstance(frame, list) or len(frame) != 3:
                return
            seq, msg, data = frame
            if type(seq) is not int or not isinstance(msg, dict) or not isinstance(data, list):
                return
            if len(data) > MAX_BATCH_MSGS or not all(isinstance(b, str) for b in data):
                return
            buffers = [base64.b64decode(b, validate=True) for b in data]
        except (ValueError, RecursionError):
            return
        self._reply = (None, [])
        try:
            self._handler(self, msg, buffers)
            self.output.value = json.dumps([seq, *self._reply], separators=(",", ":")).replace("$", "\\u0024")
        finally:
            self._reply = None

    def close(self):
        self._handler = None
        self.input.unobserve(self._receive, names="value")
        self.input.value = self.output.value = ""
        self.status.value = "closed"
        for child in self.box.children:
            child.close()
        self.box.close()
