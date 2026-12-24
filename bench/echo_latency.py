"""Keystroke echo latency, layer by layer (no browser).

    python bench/echo_latency.py --runtime   # Python client -> runtime -> bash PTY echo
    python bench/echo_latency.py --kernel    # bare Jupyter comm round trip (no KernelStudio)
    python bench/echo_latency.py --widget    # the KernelStudio widget through a real kernel

--runtime needs the runtime binary (an installed wheel, or KERNELSTUDIO_RUNTIME
pointing at target/release/kernelstudio-runtime). --kernel and --widget need
jupyter_client and ipykernel; --widget also needs kernelstudio installed in
the kernel's environment. Browser-side latency is measured by e2e/latency.mjs.
"""

from __future__ import annotations

import argparse
import statistics
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

N = 30


def report(name: str, lat: list) -> None:
    lat = sorted(lat)
    p90 = lat[int(len(lat) * 0.9) - 1]
    print(f"{name}: median {statistics.median(lat):.2f} ms, p90 {p90:.2f} ms, max {lat[-1]:.2f} ms (n={len(lat)})")


def bench_runtime() -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
    from kernelstudio._runtime import Runtime

    ws = Path(tempfile.mkdtemp())
    (ws / "w").mkdir()
    got = threading.Event()
    want = [b""]

    def on_message(pkt):
        m = pkt.msg
        if m.get("t") == "evt" and m.get("e") == "term.data":
            rt.send_raw({"t": "note", "m": "term.ack", "p": {"id": m["p"]["id"], "bytes": len(pkt.attachment)}})
            if want[0] and want[0] in pkt.attachment:
                got.set()

    rt = Runtime({"roots": [{"id": "w", "path": str(ws / "w"), "writable": True}], "data_dir": str(ws / "d")}, on_message=on_message)
    rt.start()
    try:
        tid = rt.request("term.create", {"cols": 100, "rows": 30})["id"]
        time.sleep(1.5)  # let the shell print its prompt
        lat = []
        for i in range(N):
            ch = chr(97 + i % 26)
            want[0] = ch.encode()
            got.clear()
            t = time.perf_counter()
            rt.send_raw({"t": "note", "m": "term.input", "p": {"id": tid, "data": ch}})
            if not got.wait(2):
                raise TimeoutError("no echo")
            lat.append((time.perf_counter() - t) * 1000)
            time.sleep(0.05)
        report("runtime echo (Python client, bash readline)", lat)
    finally:
        rt.close()


def _kernel():
    from jupyter_client.manager import start_new_kernel

    return start_new_kernel(kernel_name="python3", cwd=tempfile.mkdtemp())


def bench_kernel() -> None:
    km, kc = _kernel()
    try:
        kc.execute_interactive(
            "import threading, queue\n"
            "q = queue.Queue()\n"
            "def _w():\n"
            "    while True:\n"
            "        c, d = q.get(); c.send(d)\n"
            "threading.Thread(target=_w, daemon=True).start()\n"
            "def _target(comm, msg):\n"
            "    comm.on_msg(lambda m: q.put((comm, m['content']['data'])))\n"
            "get_ipython().kernel.comm_manager.register_target('ks_bench', _target)\n",
            timeout=30,
            output_hook=lambda m: None,
        )
        cid = uuid.uuid4().hex
        kc.session.send(kc.shell_channel.socket, kc.session.msg("comm_open", {"comm_id": cid, "target_name": "ks_bench", "data": {}}))
        time.sleep(0.5)
        while kc.iopub_channel.msg_ready():
            kc.get_iopub_msg()
        lat = []
        for i in range(N):
            t = time.perf_counter()
            kc.session.send(kc.shell_channel.socket, kc.session.msg("comm_msg", {"comm_id": cid, "data": {"i": i}}))
            while True:
                m = kc.get_iopub_msg(timeout=5)
                if m["msg_type"] == "comm_msg" and m["content"]["data"].get("i") == i:
                    break
            lat.append((time.perf_counter() - t) * 1000)
            time.sleep(0.05)
        report("bare kernel comm round trip (reply from a background thread)", lat)
    finally:
        kc.stop_channels()
        km.shutdown_kernel(now=True)


def bench_widget() -> None:
    km, kc = _kernel()
    try:
        opens = []

        def hook(m):
            if m["msg_type"] == "comm_open":
                opens.append((m["content"]["comm_id"], m["content"]["data"].get("state", {}).get("_model_name")))

        kc.execute_interactive("import kernelstudio\nstudio = kernelstudio.launch()", timeout=60, output_hook=hook)
        cid = next(c for c, name in opens if name == "AnyModel")

        def send(content):
            kc.session.send(kc.shell_channel.socket, kc.session.msg("comm_msg", {"comm_id": cid, "data": {"method": "custom", "content": content}}))

        def wait_for(pred, timeout=10.0):
            end = time.time() + timeout
            while time.time() < end:
                m = kc.get_iopub_msg(timeout=timeout)
                if m["msg_type"] == "comm_msg" and m["content"]["comm_id"] == cid:
                    r = pred(m["content"]["data"].get("content", {}), m.get("buffers") or [])
                    if r:
                        return r
            raise TimeoutError

        send({"k": "hello", "view": "bench", "focused": True})
        wait_for(lambda d, b: d.get("k") == "welcome")
        send({"k": "batch", "view": "bench", "msgs": [{"t": "req", "id": "f:1", "m": "term.create", "p": {"cols": 100, "rows": 30}}]})
        tid = wait_for(lambda d, b: next((x["r"]["id"] for x in d.get("msgs", []) if x.get("id") == "f:1"), None))
        time.sleep(1.5)
        while kc.iopub_channel.msg_ready():
            kc.get_iopub_msg()
        lat = []
        for i in range(N):
            ch = chr(97 + i % 26)
            t = time.perf_counter()
            send({"k": "batch", "view": "bench", "msgs": [{"t": "note", "m": "term.input", "p": {"id": tid, "data": ch}}]})
            wait_for(lambda d, b: any(x.get("e") == "term.data" and ch.encode() in bytes(b[x["a"]]) for x in d.get("msgs", []) if "a" in x))
            lat.append((time.perf_counter() - t) * 1000)
            time.sleep(0.1)
        report("KernelStudio widget echo through a kernel (no browser)", lat)
        kc.execute_interactive("studio.close()", timeout=30, output_hook=lambda m: None)
    finally:
        kc.stop_channels()
        km.shutdown_kernel(now=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--runtime", action="store_true")
    ap.add_argument("--kernel", action="store_true")
    ap.add_argument("--widget", action="store_true")
    a = ap.parse_args()
    if not (a.runtime or a.kernel or a.widget):
        a.runtime = True
    if a.runtime:
        bench_runtime()
    if a.kernel:
        bench_kernel()
    if a.widget:
        bench_widget()
