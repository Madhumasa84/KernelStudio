import os
import time

import pytest

from kernelstudio._runtime import Runtime, RuntimeError_


def test_requests_errors_and_clean_exit(runtime, ws):
    assert runtime.welcome["protocol"] == 1
    runtime.request("fs.write", {"root": "work", "path": "a.txt", "content": "hi"})
    names = [e["name"] for e in runtime.request("fs.list", {"root": "work"})["entries"]]
    assert "a.txt" in names
    with pytest.raises(RuntimeError_) as e:
        runtime.request("fs.read", {"root": "work", "path": "../../etc/passwd"})
    assert e.value.code == "outside_workspace"
    with pytest.raises(RuntimeError_) as e:
        runtime.request("fs.write", {"root": "input", "path": "x", "content": "x"})
    assert e.value.code == "read_only"
    pid = runtime.pid
    assert runtime.close() == 0
    time.sleep(0.2)
    assert not os.path.exists(f"/proc/{pid}") or "Z" in open(f"/proc/{pid}/stat").read().split()[2]


def test_runtime_survives_kernel_side_garbage(runtime):
    # Python-side requests use the reserved py: namespace; a frontend can
    # never answer them because the relay refuses those ids.
    assert runtime.request("session.ping", {}) is not None


def test_terminals_are_killed_on_close(ws):
    rt = Runtime({"roots": [{"id": "work", "path": str(ws / "work"), "writable": True}], "data_dir": str(ws / "data")})
    rt.start()
    t = rt.request("term.create", {})
    pid = t["pid"]
    assert os.path.exists(f"/proc/{pid}")
    rt.close()
    deadline = time.time() + 5
    while time.time() < deadline and os.path.exists(f"/proc/{pid}"):
        time.sleep(0.1)
    assert not os.path.exists(f"/proc/{pid}")


@pytest.mark.parametrize(
    "program, keys, quit",
    [("vim -u NONE -N note.txt", "ihello\x1b", ":wq\r"), ("htop -d 10", "", "q")],
)
def test_full_screen_programs(ws, program, keys, quit):
    """Full-screen programs get the alternate screen, keystrokes and resizes,
    and give the screen back on exit."""
    import shutil
    import threading

    if not shutil.which(program.split()[0]):
        pytest.skip(f"{program.split()[0]} is not installed")
    out = bytearray()
    cv = threading.Condition()

    def on_message(pkt):
        m = pkt.msg
        if m.get("t") == "evt" and m.get("e") in ("term.data", "term.resync"):
            rt.send_raw({"t": "note", "m": "term.ack", "p": {"id": m["p"]["id"], "bytes": len(pkt.attachment)}})
            with cv:
                out.extend(pkt.attachment)
                cv.notify_all()

    def wait_for(marker):
        with cv:
            assert cv.wait_for(lambda: marker in out, timeout=15), f"{marker!r} not seen"

    rt = Runtime({"roots": [{"id": "work", "path": str(ws / "work"), "writable": True}], "data_dir": str(ws / "data")},
                 on_message=on_message)
    rt.start()
    try:
        tid = rt.request("term.create", {"cols": 100, "rows": 30})["id"]

        def send(data):
            rt.send_raw({"t": "note", "m": "term.input", "p": {"id": tid, "data": data}})

        send(program + "; echo EXIT-$((40+2))\r")
        wait_for(b"\x1b[?1049h")
        if keys:
            send(keys)
        rt.request("term.resize", {"id": tid, "cols": 80, "rows": 24})
        time.sleep(0.3)
        send(quit)
        wait_for(b"\x1b[?1049l")
        wait_for(b"EXIT-42")
        if program.startswith("vim"):
            assert (ws / "work" / "note.txt").read_text().strip() == "hello"
    finally:
        rt.close()
