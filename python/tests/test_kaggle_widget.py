import base64
import json
import re

import ipywidgets as widgets

from kernelstudio._kaggle_widget import KaggleWidget
from kernelstudio._widget import Relay
from kernelstudio._protocol import Packet


class Stub:
    def frontend_info(self):
        return {"alive": True}


def test_kaggle_stock_widgets_round_trip_and_cleanup():
    w = KaggleWidget(info={}, height=600)
    assert isinstance(w.box, widgets.VBox)
    assert w.box._model_module == "@jupyter-widgets/controls"
    assert w.box.children[-1].outputs[0]["data"]["application/javascript"]
    r = Relay(Stub(), w, pull=True)
    try:
        def request(seq, kind, view="a"):
            w.input.value = json.dumps([seq, {"view": view, "k": kind}, []])
            n, msg, buffers = json.loads(w.output.value)
            assert seq == n
            return msg, buffers

        assert request(1, "hello")[0]["pull"]
        r.from_runtime(Packet({"t": "res", "id": "f:1", "ok": True, "r": "synthetic-marker"}, b"\0*\xff"))
        assert request(2, "pull", "b")[0]["k"] == "inactive"
        msg, buffers = request(3, "pull")
        assert msg["msgs"][0]["r"] == "synthetic-marker"
        assert base64.b64decode(buffers[0]) == b"\0*\xff"
        w.input.value = ""
        assert not w.output.value
        assert "synthetic-marker" not in json.dumps(w.output.get_state())
        assert request(4, "pull")[0]["msgs"] == []
    finally:
        r.stop()
        w.close()


def test_kaggle_binary_input_and_invalid_envelopes(monkeypatch):
    from kernelstudio import _kaggle_widget as kw
    w = KaggleWidget(info={}, height=600)
    seen = []
    w.on_msg(lambda widget, msg, buffers: seen.append((msg, buffers)))
    try:
        monkeypatch.setattr(kw, "MAX_WIRE", 200)
        for raw in ["[", "null", "{}", "[1,{},42]", '[1,{},["?"]]', '[true,{},[]]',
                    '[2,[],[]]', '[3,{},[1]]', '[1,{},[]]' + " " * 200, "[1,{},[],[1,2,3],5]"]:
            w.input.value = raw
        assert not seen
        w.input.value = '[4,{"k":"batch"},["ACr/"]]'
        assert seen == [({"k": "batch"}, [b"\0*\xff"])]
        assert json.loads(w.output.value) == [4, None, []]
    finally:
        w.close()


def test_kaggle_replies_hold_nothing_that_a_label_would_typeset():
    w = KaggleWidget(info={}, height=600)
    reply = {"text": r"$x$ \(a\) \[b\] \_name \\server\n \begin{a}\end{a}" + "\\\r\\\"\n\ref{c} \\"}
    w.on_msg(lambda widget, msg, buffers: widget.send(reply))
    try:
        w.input.value = '[1,{"k":"pull"},[]]'
        assert json.loads(w.output.value) == [1, reply, []]
        # What MathJax looks for: its delimiters, environments, references and escapes.
        assert not re.search(r"\$|\\[(\[\\]|\\begin\s*\{|\\(eq)?ref\s*\{", w.output.value)
    finally:
        w.close()


def test_kaggle_frames_report_where_their_time_goes():
    w = KaggleWidget(info={}, height=600)
    w.on_msg(lambda widget, msg, buffers: None)
    try:
        assert w.timing() == {"frames": 0, "wakes": 0}
        frame = lambda seq, *timing: json.dumps([seq, {"k": "pull"}, [], *timing])  # noqa: E731
        w.input.value = frame(1)
        # The browser reports a frame's times with a later frame.
        w.input.value = frame(2, [1, 12.5, 480.0])
        w.input.value = frame(3, [2, 0, 520.5])
        t = w.timing()
        assert t["frames"] == 3 and t["wakes"] == 0
        assert t["queue_ms"] == {"p50": 12.5, "p95": 12.5, "max": 12.5}
        assert t["round_trip_ms"] == {"p50": 520.5, "p95": 520.5, "max": 520.5}
        # Python's own share of a frame is measured here; the rest is the link.
        assert 0 <= t["kernel_ms"]["max"] < 100
        assert 380 < t["link_ms"]["p50"] <= 520.5
        # What the browser reports is untrusted: wrong shapes and absurd values
        # are not recorded, and the frame itself is still served.
        for i, bad in enumerate([None, 7, [3], [3, "1", 2], [3, -1, 2], [3, 1, 1e12], [3, True, 2],
                                 [3.5, 1, 2], [3, 1, 2, 4], [3, float("nan"), 2]], start=4):
            w.input.value = json.dumps([i, {"k": "pull"}, [], bad])
            assert json.loads(w.output.value)[0] == i
        assert w.timing()["frames"] == 13
        assert w.timing()["round_trip_ms"] == t["round_trip_ms"]
        # A time for a frame Python never saw counts for the browser's side only.
        w.input.value = frame(14, [999, 1, 2])
        assert len(w._timing["round_trip_ms"]) == 3 and len(w._timing["kernel_ms"]) == 2
        # Waking the browser: a counter in a hidden label, nothing else.
        w.poke()
        w.poke()
        assert w.wake.value == "2" and w.timing()["wakes"] == 2
        assert "ks-wake" in w.wake._dom_classes and w.wake.layout.display == "none"
        assert len(w._handled) <= 64
    finally:
        w.close()
    assert w.wake.comm is None


def test_kaggle_launch_uses_standard_controls(monkeypatch, tmp_path):
    from kernelstudio import Studio
    from kernelstudio.providers import KaggleProvider, Root
    monkeypatch.setattr(KaggleProvider, "workspace_roots", lambda self: [Root("working", str(tmp_path), True, "Work")])
    monkeypatch.setenv("KERNELSTUDIO_DATA_DIR", str(tmp_path / "data"))
    shown = []
    monkeypatch.setattr("IPython.display.display", shown.append)
    s = Studio("kaggle")
    try:
        s.show()
        assert isinstance(shown[0], widgets.VBox)
        # Kaggle's transport: frames are answered with output, and timed.
        assert s.relay._exchange
        assert s.frontend_status()["transport"] == {"frames": 0, "wakes": 0}
        old = s.widget
        s.show()
        assert old is not s.widget and old.input.comm is None
        s.restart()
        assert s.widget.info["session"] == s.frontend_info()["session"]
    finally:
        s.close()
    assert shown[-1].comm is None
