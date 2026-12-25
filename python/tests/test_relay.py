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
    assert w.sent[-1][0] == {"k": "welcome", "view": "v1", "info": {"ok": True}, "present_ms": 40000}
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


def test_widget_tells_the_frontend_its_comm_id():
    # The frontend looks its own comm up in the host's widget manager to give
    # it a kernel subshell (frontend/src/lib/subshell.ts).
    from kernelstudio._widget import IDEWidget

    w = IDEWidget(info={}, height=760, session="s")
    assert w.model_id and w.get_state()["comm_id"] == w.model_id


def test_session_ownership_between_views():
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w)
    last = lambda: w.sent[-1][0]  # noqa: E731
    # The first view claims a free session even from a background tab.
    w.handler(w, {"k": "hello", "view": "tab1", "focused": False}, [])
    assert last()["k"] == "welcome" and r.active_view == "tab1"
    # A focused view (the tab the user is in) takes it over.
    w.handler(w, {"k": "hello", "view": "tab2", "focused": True}, [])
    assert last() == {"k": "welcome", "view": "tab2", "info": {"ok": True}, "present_ms": 40000}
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


class PokedWidget(FakeWidget):
    """A widget of the exchange transport: Python can tell the browser that output waits."""

    def __init__(self):
        super().__init__()
        self.pokes = 0

    def poke(self):
        self.pokes += 1


class AnsweringRuntime(FakeRuntime):
    """Answers on another thread, as the runtime's reader thread does."""

    def __init__(self, relay_of, delay=0.02):
        super().__init__()
        self.relay_of, self.delay = relay_of, delay

    def send_raw(self, msg, att=b""):
        import threading

        super().send_raw(msg, att)
        if msg["t"] == "req":
            pkt = proto.Packet({"t": "res", "id": msg["id"], "ok": True, "r": msg["m"]})
        elif msg["m"] == "term.input":
            pkt = proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, att or b"echo")
        else:
            return
        threading.Timer(self.delay, lambda: self.relay_of().from_runtime(pkt)).start()


def test_exchange_answers_a_frame_with_what_it_asked_for():
    import threading

    from kernelstudio import _widget

    s, w = FakeStudio(), PokedWidget()
    s.runtime = AnsweringRuntime(lambda: r)
    r = Relay(s, w, pull=True, exchange=True)
    last = lambda: w.sent[-1]  # noqa: E731
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        assert last()[0] == {"k": "welcome", "view": "v", "info": {"ok": True}, "pull": True, "exchange": True}
        # The reply to a frame carries the answers to its requests: the browser
        # has no other way to hear from the runtime before its next frame.
        w.handler(w, {"k": "batch", "view": "v", "msgs": [
            {"t": "req", "id": "f:1", "m": "fs.list", "p": {}},
            {"t": "req", "id": "f:2", "m": "fs.stat", "p": {}},
        ]}, [])
        assert [(m["id"], m["r"]) for m in last()[0]["msgs"]] == [("f:1", "fs.list"), ("f:2", "fs.stat")]
        # Typed input: the reply waits for the echo.
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.input", "p": {"id": 1}, "a": 0}]}, [b"l"])
        assert last()[0]["msgs"][0]["e"] == "term.data" and last()[1] == [b"l"]
        # ... and for what follows it closely: a command's output comes just
        # after the echo of its line, and must not cost a round trip of its own.
        output = proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, b"output")
        for after in (0.03, 0.045):
            threading.Timer(after, r.from_runtime, args=(output,)).start()
        started = time.perf_counter()
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.input", "p": {"id": 1}, "a": 0}]}, [b"ls\r"])
        assert last()[1] == [b"ls\r", b"output", b"output"] and w.pokes == 0
        assert time.perf_counter() - started < _widget.REPLY_WAIT
        # Output that never pauses does not hold the reply beyond the wait.
        flood = threading.Event()

        def print_on():
            while not flood.wait(0.005):
                r.from_runtime(output)

        threading.Thread(target=print_on).start()
        started = time.perf_counter()
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.input", "p": {"id": 1}, "a": 0}]}, [b"yes\r"])
        took = time.perf_counter() - started
        flood.set()
        assert _widget.REPLY_WAIT * 0.9 <= took < _widget.REPLY_WAIT * 2, took
        time.sleep(0.05)
        w.handler(w, {"k": "pull", "view": "v"}, [])
        pokes, sent = w.pokes, len(w.sent)
        # A frame that asks for nothing (a flow-control note) is answered at once.
        started = time.perf_counter()
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.ack", "p": {"id": 1, "bytes": 1}}]}, [])
        assert time.perf_counter() - started < _widget.REPLY_WAIT / 2
        assert last()[0] == {"k": "batch", "view": "v", "msgs": []}
        # A request that takes longer than the wait does not hold the frame:
        # its answer wakes the browser, and travels in the reply to the next frame.
        s.runtime.delay = _widget.REPLY_WAIT * 3
        started = time.perf_counter()
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "req", "id": "f:3", "m": "data.stat", "p": {}}]}, [])
        assert _widget.REPLY_WAIT <= time.perf_counter() - started < _widget.REPLY_WAIT * 2.5
        assert last()[0]["msgs"] == [] and w.pokes == pokes
        deadline = time.time() + 5
        while w.pokes == pokes and time.time() < deadline:
            time.sleep(0.01)
        assert w.pokes == pokes + 1
        w.handler(w, {"k": "pull", "view": "v", "woken": True}, [])
        assert last()[0]["msgs"][0]["id"] == "f:3"
        assert r.stats["pulls"] == 2 and r.stats["woken_pulls"] == 1
        # Nothing was sent to the browser outside a reply to one of its frames.
        assert len(w.sent) == sent + 3
    finally:
        r.stop()


def test_a_refused_request_reaches_the_page():
    """A failed reply carries its error in "e", where an event has its name."""
    refused = proto.Packet({"t": "res", "id": "f:1", "ok": False, "e": {"code": "needs_confirmation", "message": "Clone?"}})
    done = proto.Packet({"t": "res", "id": "f:2", "ok": True, "r": {}})
    # Pushed (JupyterLab): the pump sends it.
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w)
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        r.from_runtime(refused)
        r.from_runtime(done)
        time.sleep(0.1)
        msgs = [m for c, _ in w.sent if c.get("k") == "batch" for m in c["msgs"]]
        assert [m["id"] for m in msgs] == ["f:1", "f:2"]
        assert msgs[0]["e"]["code"] == "needs_confirmation"
    finally:
        r.stop()
    # Exchanged (Kaggle): a reply that comes after its frame was answered
    # wakes the page, like any output that is not periodic.
    s, w = FakeStudio(), PokedWidget()
    r = Relay(s, w, pull=True, exchange=True)
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        r.from_runtime(refused)
        assert w.pokes == 1
        w.handler(w, {"k": "pull", "view": "v", "woken": True}, [])
        assert w.sent[-1][0]["msgs"][0]["e"]["code"] == "needs_confirmation"
    finally:
        r.stop()


def test_exchange_answers_a_frame_that_holds_a_malformed_request():
    """What the browser sends is not trusted: an id that is not text is dropped, not waited for."""
    s, w = FakeStudio(), PokedWidget()
    s.runtime = AnsweringRuntime(lambda: r)
    r = Relay(s, w, pull=True, exchange=True)
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        msgs = [{"t": "req", "id": {"not": "text"}, "m": "fs.list", "p": {}},
                {"t": "note", "m": ["term.input"]},
                {"t": "req", "id": ["f:9"], "m": "fs.list", "p": {}},
                {"t": "req", "id": "f:1", "m": "fs.list", "p": {}}]
        w.handler(w, {"k": "batch", "view": "v", "msgs": msgs}, [])
        assert [m["id"] for m in w.sent[-1][0]["msgs"]] == ["f:1"]
        assert [m["id"] for m, _ in s.runtime.got] == ["f:1"]
    finally:
        r.stop()


def test_exchange_wakes_the_browser_once_for_waiting_output(monkeypatch):
    from kernelstudio import _widget

    s, w = FakeStudio(), PokedWidget()
    r = Relay(s, w, pull=True, exchange=True)
    data = proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, b"x")
    try:
        # Nobody is connected: nothing is kept and nobody is woken.
        r.from_runtime(data)
        assert w.pokes == 0 and not r._q
        w.handler(w, {"k": "hello", "view": "v"}, [])
        # One wake-up for a burst of output; the frame it causes takes all of it.
        for _ in range(5):
            r.from_runtime(data)
        assert w.pokes == 1
        w.handler(w, {"k": "pull", "view": "v", "woken": True}, [])
        assert len(w.sent[-1][0]["msgs"]) == 5
        r.from_runtime(data)
        assert w.pokes == 2
        # A wake-up that brought no frame (a hidden page, a lost message) is
        # repeated only after WAKE_AGAIN, and only when more output arrives.
        r.from_runtime(data)
        assert w.pokes == 2
        monkeypatch.setattr(_widget, "WAKE_AGAIN", 0.0)
        time.sleep(0.01)
        r.from_runtime(data)
        assert w.pokes == 3
        monkeypatch.undo()
        w.handler(w, {"k": "pull", "view": "v"}, [])
        assert r.stats["pulls"] == 2 and r.stats["woken_pulls"] == 1
        # Periodic samples and file-change notices wait for the next frame:
        # an open but idle page must not be made to send frames by them.
        for name in ("res.sample", "fs.changed"):
            r.from_runtime(proto.Packet({"t": "evt", "e": name, "p": {}}))
        assert w.pokes == 3
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.ack", "p": {"id": 1, "bytes": 1}}]}, [])
        assert [m["e"] for m in w.sent[-1][0]["msgs"]] == ["res.sample", "fs.changed"]
        # What does not fit into one reply is announced, so the browser asks again.
        monkeypatch.setattr(_widget, "MAX_BATCH_MSGS", 2)
        for _ in range(3):
            r.from_runtime(data)
        assert w.pokes == 4
        w.handler(w, {"k": "pull", "view": "v", "woken": True}, [])
        assert len(w.sent[-1][0]["msgs"]) == 2 and w.pokes == 5
        w.handler(w, {"k": "pull", "view": "v", "woken": True}, [])
        assert len(w.sent[-1][0]["msgs"]) == 1 and w.pokes == 5
        monkeypatch.undo()
        # Output that arrives after a frame's reply was put together is not
        # covered by that reply: it wakes the browser.
        collected = r._drain

        def drain_then_output():
            collected()
            r.from_runtime(data)

        r._drain = drain_then_output
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.ack", "p": {"id": 1, "bytes": 1}}]}, [])
        r._drain = collected
        assert w.sent[-1][0]["msgs"] == [] and w.pokes == 6
        # A failing wake-up (the widget is gone) does not reach the runtime's reader.
        w.handler(w, {"k": "pull", "view": "v"}, [])
        w.poke = lambda: 1 / 0
        r.from_runtime(data)
    finally:
        r.stop()


def test_polling_transports_are_not_woken():
    s, w = FakeStudio(), PokedWidget()
    r = Relay(s, w, pull=True)  # Colab: output waits for the browser's poll
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        assert "exchange" not in w.sent[-1][0]
        r.from_runtime(proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, b"x"))
        w.handler(w, {"k": "batch", "view": "v", "msgs": [{"t": "note", "m": "term.input", "p": {"id": 1}}]}, [])
        assert w.pokes == 0 and len(w.sent) == 1 and "pulls" not in r.stats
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


def _forwarded(w):
    return [m["e"] for c, _ in w.sent if c.get("k") == "batch" for m in c["msgs"]]


def test_resource_samples_stop_when_no_page_is_there(monkeypatch):
    """A closed or hidden page must not keep the kernel looking active: the
    notebook server culls idle kernels by their last output."""
    import IPython

    from kernelstudio import _widget

    monkeypatch.setattr(IPython, "get_ipython", lambda: None)  # no cell is running
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w)
    sample = proto.Packet({"t": "evt", "e": "res.sample", "p": {}})
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        r.from_runtime(sample)
        time.sleep(0.1)
        assert _forwarded(w) == ["res.sample"]
        # Nothing from the page for longer than AWAY_AFTER: samples are
        # dropped, what the user's programs print still travels.
        r._heard -= _widget.AWAY_AFTER + 1
        r.from_runtime(sample)
        r.from_runtime(proto.Packet({"t": "evt", "e": "term.data", "p": {"id": 1}}, b"x"))
        time.sleep(0.1)
        assert _forwarded(w) == ["res.sample", "term.data"]
        assert not r._q  # dropped, not kept for later
        # The page says it is on screen: samples travel again.
        w.handler(w, {"k": "present", "view": "v"}, [])
        r.from_runtime(sample)
        time.sleep(0.1)
        assert _forwarded(w) == ["res.sample", "term.data", "res.sample"]
        assert s.runtime.got == []  # "present" is for the relay, not the runtime
    finally:
        r.stop()


def test_resource_samples_keep_coming_while_a_cell_runs(monkeypatch):
    """A kernel without subshells hears nothing from the page until the cell
    ends, and a busy kernel is in use: the dashboard stays live."""
    import IPython

    from kernelstudio import _widget

    class Events:
        def __init__(self):
            self.callbacks = {}

        def register(self, name, fn):
            self.callbacks[name] = fn

        def unregister(self, name, fn):
            assert self.callbacks.pop(name) is fn

    class Shell:
        events = Events()

    monkeypatch.setattr(IPython, "get_ipython", lambda: Shell)
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w)  # as from the cell that launches the IDE
    sample = proto.Packet({"t": "evt", "e": "res.sample", "p": {}})
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        r._heard -= _widget.AWAY_AFTER + 1
        r.from_runtime(sample)
        time.sleep(0.1)
        assert _forwarded(w) == ["res.sample"]
        Shell.events.callbacks["post_run_cell"](None)
        r.from_runtime(sample)
        time.sleep(0.1)
        assert _forwarded(w) == ["res.sample"]
        Shell.events.callbacks["pre_run_cell"](None)
        r.from_runtime(sample)
        time.sleep(0.1)
        assert _forwarded(w) == ["res.sample", "res.sample"]
    finally:
        r.stop()
    assert Shell.events.callbacks == {}  # stop() leaves no hook behind


def test_only_a_pushing_transport_is_told_to_say_it_is_there():
    """A pull transport's page is heard when it fetches output; a timer there
    would make an idle page send frames."""
    s, w = FakeStudio(), FakeWidget()
    r = Relay(s, w, pull=True)
    try:
        w.handler(w, {"k": "hello", "view": "v"}, [])
        assert "present_ms" not in w.sent[-1][0]
    finally:
        r.stop()
