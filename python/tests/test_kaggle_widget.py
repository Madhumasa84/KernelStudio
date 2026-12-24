import base64
import json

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
                    '[2,[],[]]', '[3,{},[1]]', '[1,{},[]]' + " " * 200]:
            w.input.value = raw
        assert not seen
        w.input.value = '[4,{"k":"batch"},["ACr/"]]'
        assert seen == [({"k": "batch"}, [b"\0*\xff"])]
        assert json.loads(w.output.value) == [4, None, []]
    finally:
        w.close()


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
        old = s.widget
        s.show()
        assert old is not s.widget and old.input.comm is None
        s.restart()
        assert s.widget.info["session"] == s.frontend_info()["session"]
    finally:
        s.close()
    assert shown[-1].comm is None
