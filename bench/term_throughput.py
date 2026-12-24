"""Terminal throughput through the runtime and the Python client, with the
consumer acking immediately (no browser). Isolates runtime + Python costs from
notebook transport and xterm.js rendering.

    python bench/term_throughput.py [MB]
"""
import json
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from kernelstudio._runtime import Runtime  # noqa: E402

MB = int(sys.argv[1]) if len(sys.argv) > 1 else 30
ws = Path(tempfile.mkdtemp())
(ws / "work").mkdir()
got = {"bytes": 0, "resyncs": 0, "events": 0}
done = threading.Event()
rt = None


def on_message(pkt):
    m = pkt.msg
    if m.get("t") == "evt" and m.get("e") in ("term.data", "term.resync"):
        got["events"] += 1
        if m["e"] == "term.resync":
            got["resyncs"] += 1
        got["bytes"] += len(pkt.attachment)
        rt.send_raw({"t": "note", "m": "term.ack", "p": {"id": m["p"]["id"], "bytes": len(pkt.attachment)}})
        if b"END-42" in pkt.attachment:
            done.set()


rt = Runtime({"roots": [{"id": "work", "path": str(ws / "work"), "writable": True}], "data_dir": str(ws / "data")}, on_message=on_message)
rt.start()
t = rt.request("term.create", {"kind": "snippet", "lang": "sh", "code": f"head -c {MB * 1000000} /dev/zero | tr '\\0' x | fold -w 200; echo END-$((40+2))"})
t0 = time.perf_counter()
done.wait(300)
dt = time.perf_counter() - t0
rt.close()
print(json.dumps({"payload_mb": MB, "seconds": round(dt, 3), "mb_per_s": round(got["bytes"] / dt / 1e6, 1), "events": got["events"], "resyncs": got["resyncs"]}))
