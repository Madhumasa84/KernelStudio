import time

from kernelstudio import _protocol as proto
from kernelstudio._widget import Relay


class FakeWidget:
    def __init__(self):
        self.sent = []
        self.handler = None

    def on_msg(self, h):
        self.handler = h

    def send(self, content, buffers=None):
        self.sent.append((content, buffers or []))


class FakeRuntime:
    alive = True

    def __init__(self):
        self.got = []

    def send_raw(self, msg, att=b""):
        self.got.append((msg, att))


class FakeStudio:
    def __init__(self):
        self.runtime = FakeRuntime()

    def frontend_info(self):
        return {"ok": True}


def test_relay_validates_and_batches():
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w)
    w.handler(w, {"k": "hello", "view": "v1"}, [])
    assert w.sent[-1][0] == {"k": "welcome", "view": "v1", "info": {"ok": True}}
    msgs = [
        {"t": "req", "id": "f:1", "m": "fs.list", "p": {"root": "work"}},
        {"t": "req", "id": "py:1", "m": "fs.list", "p": {}},  # reserved namespace
        {"t": "req", "id": "f:2", "m": "FS.LIST", "p": {}},  # invalid method
        {"t": "hello", "protocol": 1},  # not forwardable
        {"t": "note", "m": "term.input", "p": {"id": 1}, "a": 0},
    ]
    w.handler(w, {"k": "batch", "view": "v1", "msgs": msgs}, [memoryview(b"ls\n")])
    assert [m["id"] if m["t"] == "req" else m["m"] for m, _ in s.runtime.got] == ["f:1", "term.input"]
    assert s.runtime.got[1][1] == b"ls\n"
    # A stale view is told it is inactive and its messages are dropped.
    w.handler(w, {"k": "batch", "view": "old", "msgs": msgs[:1]}, [])
    assert w.sent[-1][0]["k"] == "inactive" and len(s.runtime.got) == 2
    # Runtime output is batched with binary buffers.
    for i in range(5):
        r.from_runtime(proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, b"x" * i))
    time.sleep(0.1)
    batch = [c for c, b in w.sent if c.get("k") == "batch"]
    assert sum(len(b["msgs"]) for b in batch) == 5
    r.stop()


def test_real_widget_accepts_launch_defaults():
    # Regression: launch() passed an int height to a Unicode trait (TraitError in a live kernel).
    import inspect

    from kernelstudio._studio import Studio, _pixels, launch
    from kernelstudio._widget import IDEWidget

    default = inspect.signature(launch).parameters["height"].default
    assert IDEWidget(info={}, height=_pixels(default), session="s").height == 760
    assert IDEWidget(info={}, height=Studio("jupyter", height="900px", headless=True).height, session="s").height == 900


def test_session_ownership_between_views():
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w)
    last = lambda: w.sent[-1][0]  # noqa: E731
    # The first view claims a free session even from a background tab.
    w.handler(w, {"k": "hello", "view": "tab1", "focused": False}, [])
    assert last()["k"] == "welcome" and r.active_view == "tab1"
    # A focused view (the tab the user is in) takes it over.
    w.handler(w, {"k": "hello", "view": "tab2", "focused": True}, [])
    assert last() == {"k": "welcome", "view": "tab2", "info": {"ok": True}}
    # A background view re-rendering later does not steal it back.
    w.handler(w, {"k": "hello", "view": "tab1b", "focused": False}, [])
    assert last() == {"k": "inactive", "view": "tab1b"} and r.active_view == "tab2"
    # "Use it here" always takes over.
    w.handler(w, {"k": "takeover", "view": "tab1b"}, [])
    assert r.active_view == "tab1b"
    # Displaying the IDE again frees the session for the new output.
    r.release()
    w.handler(w, {"k": "hello", "view": "new", "focused": False}, [])
    assert r.active_view == "new"
    # Malformed view ids are ignored.
    w.handler(w, {"k": "takeover", "view": "x" * 65}, [])
    w.handler(w, {"k": "takeover", "view": 7}, [])
    assert r.active_view == "new"
    r.stop()


def test_unclaimed_or_malformed_batches_are_not_forwarded():
    s, w = FakeStudio(), FakeWidget()
    relay = Relay(s, w)
    try:
        msg = {"t": "req", "m": "session.ping", "id": "f:1"}
        w.handler(w, {"k": "batch", "msgs": [msg]}, [])
        assert not s.runtime.got
        w.handler(w, {"k": "hello", "view": "v"}, [])
        for msgs in (3, [dict(msg, a=True)], [dict(msg, a=1)], [dict(msg, p=3)],
                     [dict(msg, id="x\n")], [dict(msg, m="session.ping\n")]):
            w.handler(w, {"k": "batch", "view": "v", "msgs": msgs}, [])
        assert not s.runtime.got
    finally:
        relay.stop()


def test_backpressure_and_stop_release_the_reader():
    import threading
    from kernelstudio import _widget

    s, w = FakeStudio(), FakeWidget()
    entered, release = threading.Event(), threading.Event()
    def slow(*args, **kwargs):
        entered.set()
        release.wait(5)
    w.send = slow
    r = Relay(s, w)
    packet = proto.Packet({"t": "evt", "e": "test"}, b"x" * (1 << 20))
    try:
        r.from_runtime(packet)
        assert entered.wait(2)
        thread = threading.Thread(target=lambda: [r.from_runtime(packet) for _ in range(40)])
        thread.start()
        thread.join(0.2)
        assert thread.is_alive()
        assert len(r._q) * len(packet.attachment) <= 2 * _widget.MAX_BATCH_BYTES
    finally:
        r.stop()
        release.set()
    thread.join(2)
    assert not thread.is_alive() and not r._q


def test_colab_delivery_only_during_active_callback():
    import threading

    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w, pull=True)
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        pkt = proto.Packet({"t": "res", "id": "f:1", "ok": True}, b"x")
        worker = threading.Thread(target=r.from_runtime, args=(pkt,))
        worker.start()
        worker.join(1)
        w.handler(w, {"k": "pull", "view": "stale"}, [])
        assert not any(m["k"] == "batch" for m, _ in w.sent)
        w.handler(w, {"k": "pull", "view": "v"}, [])
        assert w.sent[-1][0]["msgs"][0]["id"] == "f:1"
        assert w.sent[-1][1] == [b"x"]
        w.handler(w, {"k": "pull", "view": "v"}, [])
        assert w.sent[-1][0]["msgs"] == []
        assert not r.stats["confirmed"]
        w.handler(w, {"k": "received", "view": "stale"}, [])
        assert not r.stats["confirmed"]
        w.handler(w, {"k": "received", "view": "v"}, [])
        assert r.stats["confirmed"]
        r.release()
        assert not r.stats["confirmed"]
    finally:
        r.stop()


def test_colab_pull_overflow_releases_disconnected_client(monkeypatch):
    from kernelstudio import _widget

    monkeypatch.setattr(_widget, "MAX_BATCH_MSGS", 1)
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w, pull=True)
    try:
        w.handler(w, {"k": "hello", "view": "old"}, [])
        for _ in range(3):
            r.from_runtime(proto.Packet({"t": "evt", "e": "res.sample"}))
        assert r.active_view is None
        assert not r._q and r._queued_bytes == 0
        w.handler(w, {"k": "pull", "view": "old"}, [])
        assert w.sent[-1][0]["k"] == "inactive"
    finally:
        r.stop()


def test_pump_sends_in_the_context_of_the_latest_browser_message():
    # ipykernel 7.4 routes a widget's incoming messages to the subshell of the
    # request that was current when the widget last sent. It reads that from a
    # context variable, which the pump thread would otherwise not have: it then
    # fell back to the busy main shell, and browser input waited for the cell.
    import contextvars
    import threading

    parent = contextvars.ContextVar("parent", default="busy cell on the main shell")

    class ContextWidget(FakeWidget):
        def send(self, content, buffers=None):
            self.sent.append((content, parent.get()))

    s, w = FakeStudio(), ContextWidget()
    r = Relay(s, w)

    def browser_message(msg, request):
        # Each kernel thread handles a message in a context with its request.
        def handle():
            parent.set(request)
            w.handler(w, msg, [])
        t = threading.Thread(target=contextvars.copy_context().run, args=(handle,))
        t.start()
        t.join()

    browser_message({"k": "hello", "view": "v1"}, "comm_msg on subshell A")
    browser_message({"k": "batch", "view": "v1", "msgs": [{"t": "note", "m": "term.input", "p": {"id": 1}}]},
                    "comm_msg on subshell B")
    r.from_runtime(proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, b"x"))
    deadline = time.time() + 5
    while not any(c.get("k") == "batch" for c, _ in w.sent) and time.time() < deadline:
        time.sleep(0.01)
    sent = [ctx for c, ctx in w.sent if c.get("k") == "batch"]
    assert sent and set(sent) == {"comm_msg on subshell B"}, w.sent
    r.stop()


def test_redisplay_sends_from_the_calling_cell(monkeypatch, tmp_path):
    # ipykernel 7.4 routes a widget's browser messages to the subshell that
    # last sent on it, so a re-display must send from the launching cell's
    # request: otherwise a route left by a restart elsewhere survives a reload.
    from kernelstudio import Studio
    from kernelstudio.providers import JupyterProvider, Root
    monkeypatch.setattr(JupyterProvider, "workspace_roots", lambda self: [Root("ws", str(tmp_path), True, "Work")])
    monkeypatch.setenv("KERNELSTUDIO_DATA_DIR", str(tmp_path / "data"))
    shown = []
    monkeypatch.setattr("IPython.display.display", shown.append)
    s = Studio("jupyter")
    try:
        s.show()
        sent = []
        monkeypatch.setattr(s.widget, "send_state", lambda key=None: sent.append(key))
        first = s.widget
        s.show()
        assert s.widget is first and shown == [first, first]
        assert sent == ["height"]
    finally:
        s.close()
