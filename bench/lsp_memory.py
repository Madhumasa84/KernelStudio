"""Memory of a Python language server: with a project open, and after it stops.

    python bench/lsp_memory.py [--project DIR] [--idle SECONDS] FILE [FILE...]

Opens the files (paths in the project; default: this repository's Python
package) in the first language server on PATH, waits for its problems, asks
for a completion and a hover, and adds up the resident memory of the server's
processes. Then it closes the files and waits for the runtime to stop the
server. --idle shortens the ten minutes after which it does (KS_LSP_IDLE_S).
"""

from __future__ import annotations

import argparse
import json
import os
import tempfile
import time
from pathlib import Path

from runtime_bench import REPO, Client, rss_mb

SETTLE_S = 10


def members(session: int) -> list:
    """Processes of the server's session: it is started as the leader of one."""
    found = []
    for stat in Path("/proc").glob("[0-9]*/stat"):
        try:
            if int(stat.read_text().rsplit(")", 1)[1].split()[3]) == session:
                found.append(int(stat.parent.name))
        except OSError:
            pass  # it has just exited
    return found


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("files", nargs="*", default=["kernelstudio/_widget.py", "kernelstudio/_runtime.py", "kernelstudio/_studio.py"])
    ap.add_argument("--project", type=Path, default=REPO / "python")
    ap.add_argument("--idle", type=int)
    args = ap.parse_args()
    if args.idle is not None:
        os.environ["KS_LSP_IDLE_S"] = str(args.idle)

    with tempfile.TemporaryDirectory(prefix="ks-bench-") as tmp:
        (Path(tmp) / "work").symlink_to(args.project.resolve())
        c = Client(Path(tmp))
        c.rt.start()
        runtime = c.rt.pid
        out = {"runtime_before_mb": round(rss_mb(runtime), 1)}

        t0 = time.perf_counter()
        started, _ = c.call("lsp.start", {"root": "work"})
        out["server"] = started["server"]
        for path in args.files:
            text = (args.project / path).read_text()
            c.rt.send_raw({"t": "note", "m": "lsp.open", "p": {"root": "work", "path": path, "version": 1, "text": text}})
        for path in args.files:
            at = {"root": "work", "path": path, "position": {"line": 20, "character": 0}}
            c.call("lsp.complete", at)
            c.call("lsp.hover", at)
        out["first_answers_s"] = round(time.perf_counter() - t0, 2)
        time.sleep(SETTLE_S)

        server = next(p for p in c.call("proc.list", {})[0]["processes"] if p["kind"] == "language server" and p["state"] == "running")
        pids = members(server["pid"])
        out.update(files=len(args.files), processes=len(pids), server_mb=round(sum(map(rss_mb, pids)), 1), runtime_open_mb=round(rss_mb(runtime), 1))

        t0 = time.perf_counter()
        for path in args.files:
            c.rt.send_raw({"t": "note", "m": "lsp.close", "p": {"root": "work", "path": path}})
        while members(server["pid"]):
            time.sleep(0.5)
        out.update(stopped_after_s=round(time.perf_counter() - t0, 1), server_after_mb=0.0, runtime_after_mb=round(rss_mb(runtime), 1))
        c.rt.close()
    print(json.dumps(out, indent=2))


if __name__ == "__main__":
    main()
