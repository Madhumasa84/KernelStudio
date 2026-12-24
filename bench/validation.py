"""Bounded local benchmark. Run with the wheel installed in a disposable environment."""
import concurrent.futures
import json
import math
import os
import platform
import pty
import select
import tempfile
import time
from pathlib import Path

os.environ["KERNELSTUDIO_TEST_INSTALLED"] = "1"
from runtime_bench import Client, bench_idle, bench_large_file, bench_terminals, find_binary, rss_mb

clock = time.perf_counter


def stats(times):
    values = sorted(times)
    return {"n": len(values), **{f"p{p}": round(values[math.ceil(len(values)*p/100)-1], 3)
                                for p in (50, 95, 99) if len(values) >= 100 or p != 99}}


def measure(func, n=100):
    times = []
    for i in range(n):
        t = clock()
        func(i)
        times.append((clock()-t)*1000)
    return stats(times)


def python_echo():
    pid, fd = pty.fork()
    if not pid:
        os.execl("/bin/bash", "bash", "--norc", "--noprofile")
    def sample(i):
        os.write(fd, f"echo mark-$(({i}+1))-ok\n".encode())
        data = b""
        while f"mark-{i+1}-ok".encode() not in data:
            assert select.select([fd], [], [], 10)[0]
            data += os.read(fd, 4096)
    try:
        sample(-1)
        return measure(sample)
    finally:
        os.close(fd)
        os.waitpid(pid, 0)


def main(ws):
    work = ws / "work"
    work.mkdir()
    result = {"platform": platform.platform(), "python": platform.python_version(),
              "cpus": os.cpu_count(), "binary_bytes": find_binary().stat().st_size,
              "cpu": next(x.split(":")[1].strip() for x in Path("/proc/cpuinfo").read_text().splitlines()
                          if x.startswith("model name"))}
    starts, stops = [], []
    for i in range(31):
        c = Client(ws)
        t = clock()
        c.rt.start()
        starts.append((clock()-t)*1000)
        pid = c.rt.pid
        t = clock()
        assert c.rt.close() == 0 and not Path(f"/proc/{pid}").exists()
        stops.append((clock()-t)*1000)
    result.update(first_start_ms=starts[0], warm_start_ms=stats(starts[1:]),
                  shutdown_ms=stats(stops), python_pty_ms=python_echo())
    c = Client(ws)
    c.rt.start()
    def call(m, **p):
        return c.call(m, p, timeout=30)[0]
    try:
        result["idle"] = bench_idle(c, 6)
        result["ipc_ms"] = measure(lambda _: call("session.ping"))
        shells = []
        result["rss_mib"] = {}
        for i in range(10):
            shells.append(call("term.create"))
            if len(shells) in (4, 10):
                time.sleep(.3)
                result["rss_mib"][len(shells)] = round(rss_mb(c.rt.pid), 2)
                assert len(call("term.list")["terminals"]) == len(shells)
        def sample(i):
            tid = shells[i % 10]["id"]
            mark = f"mark-{i+1}-ok".encode()
            c.expect(mark)
            c.rt.send_raw({"t": "note", "m": "term.input",
                           "p": {"id": tid, "data": f"echo mark-$(({i}+1))-ok\n"}})
            c.wait(mark, 10)
        sample(-1)
        result["shell_roundtrip_ms"] = measure(sample)
        result["resize_ms"] = measure(lambda i: call("term.resize", id=shells[i%10]["id"], cols=80+i, rows=24+i%3))
        for item in shells:
            call("term.close", id=item["id"], confirm=True)
        for _ in range(20):
            call("term.close", id=call("term.create")["id"], confirm=True)
        time.sleep(.5)
        assert all(not Path(f"/proc/{s['pid']}").exists() for s in shells)
        result["terminals"] = bench_terminals(c, 5)
        result["transfer"] = bench_large_file(c, ws, 16)
        result["listing_ms"] = {}
        for count in (1000, 10000):
            directory = work / str(count)
            directory.mkdir()
            for i in range(count):
                (directory / str(i)).touch()
            def listing(i):
                r = call("fs.list", root="work", path=str(count), limit=500, offset=i*500%count)
                assert r["total"] == count and len(r["entries"]) == 500
            result["listing_ms"][count] = measure(listing)
        rev = None
        def save(i):
            nonlocal rev
            rev = call("fs.write", root="work", path="example.py", content="x"*4096,
                       expected_revision=rev)["revision"]
        result["save_ms"] = measure(save)
        def writer(i):
            path = f".hidden {i} π"
            call("fs.write", root="work", path=path, content="searchword")
            assert c.call("fs.read", {"root":"work", "path":path})[1] == b"searchword"
        call("fs.watch", root="work", path="")
        with concurrent.futures.ThreadPoolExecutor(8) as pool:
            list(pool.map(writer, range(100)))
        assert len(call("fs.search", root="work", content=True, include_hidden=True, query="searchword")["results"]) == 100
        deep = work.joinpath(*(["d"]*60))
        deep.mkdir(parents=True)
        for method, params in [("create", {}), ("copy", {"to_path":"copy"})]:
            call("fs."+method, root="work", path=str(deep.relative_to(work)/"empty"), **params)
        call("fs.move", root="work", path="copy", to_path="moved")
        call("fs.delete", root="work", path="moved", confirm=True)
        (work / "large.txt").write_bytes(b"a"*(7<<20))
        try:
            call("fs.read", root="work", path="large.txt")
            raise AssertionError("large read should be refused")
        except RuntimeError as e:
            assert "too_large" in str(e)
        result["rss_after_mib"] = round(rss_mb(c.rt.pid), 2)
        result["checks"] = ["10 shells", "20 cycles", "100 resizes", "100 concurrent file pairs (8 workers)",
                            "hidden unicode names and search", "60 levels", "empty copy move delete", "7 MiB refusal"]
    finally:
        c.rt.close()
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as d:
        main(Path(d))
