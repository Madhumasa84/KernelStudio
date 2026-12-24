"""Runtime performance benchmark: startup, memory, CPU, terminals, files.

    python bench/runtime_bench.py [--quick] > bench/results/runtime-<date>.json

Talks to the runtime through the Python client only (no notebook, no
browser), so it measures the runtime and the IPC layer. Notebook transport
and rendering are measured by e2e/jupyter.mjs and e2e/latency.mjs.
From a source tree it uses target/release/kernelstudio-runtime.
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import statistics
import sys
import tempfile
import threading
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
if os.getenv("KERNELSTUDIO_TEST_INSTALLED") != "1":
    sys.path.insert(0, str(REPO / "python"))
    if "KERNELSTUDIO_RUNTIME" not in os.environ and (REPO / "target/release/kernelstudio-runtime").exists():
        os.environ["KERNELSTUDIO_RUNTIME"] = str(REPO / "target/release/kernelstudio-runtime")

from kernelstudio._runtime import Runtime, find_binary  # noqa: E402

TICK = os.sysconf("SC_CLK_TCK")


def rss_mb(pid: int) -> float:
    for line in Path(f"/proc/{pid}/status").read_text().splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1]) / 1024
    return 0.0


def cpu_s(pid: int) -> float:
    f = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return (int(f[11]) + int(f[12])) / TICK  # utime + stime


class Client:
    """Runtime plus an event pump that acks terminal output immediately."""

    def __init__(self, ws: Path):
        self.ws = ws
        self.out: dict = {}
        self.marks: dict = {}
        self.replies: dict = {}
        self.cv = threading.Condition()
        self.seq = 0
        roots = [{"id": "work", "path": str(ws / "work"), "writable": True}]
        self.rt = Runtime({"roots": roots, "data_dir": str(ws / "data")}, on_message=self.on_message)

    def on_message(self, pkt) -> None:
        m = pkt.msg
        if m.get("t") == "res":
            with self.cv:
                self.replies[m["id"]] = (m, pkt.attachment)
                self.cv.notify_all()
            return
        if m.get("t") == "evt" and m.get("e") in ("term.data", "term.resync"):
            tid = m["p"]["id"]
            self.rt.send_raw({"t": "note", "m": "term.ack", "p": {"id": tid, "bytes": len(pkt.attachment)}})
            with self.cv:
                buf = self.out.setdefault(tid, bytearray())
                buf.extend(pkt.attachment)
                if len(buf) > 1 << 16:
                    del buf[: len(buf) - (1 << 16)]
                for mark in list(self.marks):
                    if mark in buf and self.marks[mark] is None:
                        self.marks[mark] = time.perf_counter()
                self.cv.notify_all()

    def call(self, method: str, params: dict, att: bytes = b"", timeout: float = 120):
        """Request returning (result, attachment)."""
        with self.cv:
            self.seq += 1
            rid = f"b:{self.seq}"
        self.rt.send_raw({"t": "req", "id": rid, "m": method, "p": params}, att)
        with self.cv:
            if not self.cv.wait_for(lambda: rid in self.replies, timeout):
                raise TimeoutError(method)
            m, a = self.replies.pop(rid)
        if not m.get("ok"):
            raise RuntimeError(f"{method}: {m.get('e')}")
        return m.get("r"), a

    def expect(self, mark: bytes) -> None:
        with self.cv:
            self.marks[mark] = None

    def wait(self, mark: bytes, timeout: float = 300) -> float:
        with self.cv:
            self.cv.wait_for(lambda: self.marks.get(mark) is not None, timeout)
            t = self.marks.pop(mark)
        if t is None:
            raise TimeoutError(mark)
        return t


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(len(xs) * p))]


def bench_startup(ws: Path, n: int) -> dict:
    times = []
    for _ in range(n):
        rt = Runtime({"roots": [{"id": "work", "path": str(ws / "work"), "writable": True}], "data_dir": str(ws / "data")})
        t0 = time.perf_counter()
        rt.start()
        times.append((time.perf_counter() - t0) * 1000)
        rt.close()
    return {"runs": n, "spawn_to_welcome_ms_median": round(statistics.median(times), 1), "p90_ms": round(pct(times, 0.9), 1)}


def bench_idle(c: Client, seconds: float) -> dict:
    pid = c.rt.pid
    time.sleep(0.5)
    r0, c0 = rss_mb(pid), cpu_s(pid)
    time.sleep(seconds)
    idle = {"rss_mb": round(rss_mb(pid), 1), "rss_mb_at_start": round(r0, 1), "cpu_percent": round((cpu_s(pid) - c0) / seconds * 100, 2), "seconds": seconds}
    # Monitoring on: the resource dashboard subscribes at 2 s.
    c.call("res.subscribe", {"interval_ms": 2000})
    c0 = cpu_s(pid)
    time.sleep(seconds)
    idle["cpu_percent_with_dashboard"] = round((cpu_s(pid) - c0) / seconds * 100, 2)
    c.call("res.unsubscribe", {})
    return idle


def echo_latencies(c: Client, tid: str, n: int) -> list:
    lat = []
    for i in range(n):
        mark = f"pong{i}x".encode()
        c.expect(mark)
        t0 = time.perf_counter()
        c.rt.send_raw({"t": "note", "m": "term.input", "p": {"id": tid, "data": f"echo pong{i}x\n"}})
        lat.append((c.wait(mark, 30) - t0) * 1000)
        time.sleep(0.02)
    return lat


def bench_terminals(c: Client, mb: int) -> dict:
    pid = c.rt.pid
    sh = c.call("term.create", {})[0]["id"]
    time.sleep(0.5)
    quiet = echo_latencies(c, sh, 30)
    # Four terminals each print `mb` MB at once while a fifth stays interactive.
    peak = [rss_mb(pid)]
    stop = threading.Event()

    def sample():
        while not stop.is_set():
            peak.append(rss_mb(pid))
            time.sleep(0.05)

    threading.Thread(target=sample, daemon=True).start()
    c0 = cpu_s(pid)
    t0 = time.perf_counter()
    floods = []
    for k in range(4):
        # The marker is computed by the shell, so it never matches the code itself.
        mark = f"END-{k}-2DONE".encode()
        c.expect(mark)
        code = f"head -c {mb * 1000000} /dev/zero | tr '\\0' x | fold -w 200; echo END-{k}-$((1+1))DONE"
        floods.append((mark, c.call("term.create", {"kind": "snippet", "lang": "sh", "code": code})[0]["id"]))
    time.sleep(0.3)
    noisy = echo_latencies(c, sh, 30)
    ends = [c.wait(mark, 600) - t0 for mark, _ in floods]
    wall = time.perf_counter() - t0
    cpu = cpu_s(pid) - c0
    stop.set()
    for _, tid in floods:
        c.call("term.close", {"id": tid})
    c.call("term.close", {"id": sh})
    return {
        "echo_ms_quiet": {"median": round(statistics.median(quiet), 2), "p90": round(pct(quiet, 0.9), 2)},
        "echo_ms_while_4_terminals_flood": {"median": round(statistics.median(noisy), 2), "p90": round(pct(noisy, 0.9), 2), "max": round(max(noisy), 2)},
        "flood": {"terminals": 4, "mb_each": mb, "seconds_total": round(wall, 2), "per_terminal_seconds": [round(e, 2) for e in ends],
                  "aggregate_mb_per_s": round(4 * mb / wall, 1), "runtime_cpu_seconds": round(cpu, 2)},
        "peak_rss_mb_during_flood": round(max(peak), 1),
    }


def bench_listing(c: Client, ws: Path, counts) -> dict:
    out = {}
    for n in counts:
        d = ws / "work" / f"dir{n}"
        d.mkdir()
        for i in range(n):
            (d / f"file_{i:06d}.txt").touch()
        times = []
        for _ in range(5):
            t0 = time.perf_counter()
            r, _ = c.call("fs.list", {"root": "work", "path": d.name, "limit": 500})
            times.append((time.perf_counter() - t0) * 1000)
        assert r["total"] == n, r["total"]
        out[f"{n}_entries"] = {"first_page_500_ms_median": round(statistics.median(times), 1)}
    return out


def bench_large_file(c: Client, ws: Path, mb: int) -> dict:
    size = mb << 20
    block = os.urandom(1 << 20)
    r, _ = c.call("fs.upload_begin", {"root": "work", "path": "big.bin", "size": size})
    uid, chunk = r["upload_id"], r["chunk_size"]
    t0 = time.perf_counter()
    off = 0
    while off < size:
        n = min(chunk, size - off)
        c.call("fs.upload_chunk", {"upload_id": uid, "offset": off}, (block * (chunk // len(block) + 1))[:n])
        off += n
    up = time.perf_counter() - t0
    # Finishing fsyncs the temporary file and renames it into place; its cost
    # depends on the filesystem and on other dirty data, so it is reported
    # separately from streaming throughput.
    t1 = time.perf_counter()
    c.call("fs.upload_finish", {"upload_id": uid})
    finish_ms = (time.perf_counter() - t1) * 1000
    t0 = time.perf_counter()
    off, got = 0, 0
    while off < size:
        _, a = c.call("fs.read_chunk", {"root": "work", "path": "big.bin", "offset": off, "length": 4 << 20})
        got += len(a)
        off += 4 << 20
    down = time.perf_counter() - t0
    assert got == size and (ws / "work" / "big.bin").stat().st_size == size
    return {"mb": mb, "upload_mb_per_s": round(mb / up, 1), "upload_chunk_bytes": chunk, "upload_finish_fsync_ms": round(finish_ms), "download_mb_per_s": round(mb / down, 1), "download_chunk_bytes": 4 << 20,
            "peak_rss_mb_after": round(rss_mb(c.rt.pid), 1)}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true")
    a = ap.parse_args()
    ws = Path(tempfile.mkdtemp(prefix="ks-bench-"))
    (ws / "work").mkdir()
    result = {
        "date": time.strftime("%Y-%m-%d"),
        "runtime_binary_mb": round(find_binary().stat().st_size / 1e6, 2),
        "machine": {"os": platform.platform(), "cpus": os.cpu_count(), "python": platform.python_version()},
        "startup": bench_startup(ws, 5 if a.quick else 20),
    }
    c = Client(ws)
    c.rt.start()
    try:
        result["idle"] = bench_idle(c, 3 if a.quick else 10)
        result["terminals"] = bench_terminals(c, 5 if a.quick else 30)
        result["listing"] = bench_listing(c, ws, (1000, 10000) if a.quick else (1000, 10000, 100000))
        result["large_file"] = bench_large_file(c, ws, 64 if a.quick else 512)
        result["rss_mb_end"] = round(rss_mb(c.rt.pid), 1)
    finally:
        c.rt.close()
    json.dump(result, sys.stdout, indent=1)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
