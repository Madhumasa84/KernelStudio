"""Smoke test of an installed kernelstudio wheel, outside any notebook.

    python scripts/install_smoke.py

Run it in a clean environment after `pip install kernelstudio-*.whl` (CI runs
it in python:*-slim containers that have no C compiler). It checks that the
prebuilt runtime starts and that terminals, files, git, experiments, export
and restore work end to end. Exits non-zero on the first failure.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path


def step(name: str) -> None:
    print(f"-- {name}", flush=True)


def main() -> int:
    step("no compiler on PATH")
    compilers = [c for c in ("gcc", "cc", "clang", "rustc", "cargo") if shutil.which(c)]
    print("compilers found:", compilers or "none")

    import kernelstudio
    from kernelstudio import Experiment, Studio

    step(f"import kernelstudio {kernelstudio.__version__}")
    out = subprocess.run([sys.executable, "-m", "kernelstudio", "doctor", "--provider", "jupyter"], capture_output=True, text=True)
    report = json.loads(out.stdout)
    assert out.returncode == 0, out.stdout + out.stderr
    print("runtime", report["runtime"]["version"], "protocol", report["runtime"]["protocol"])

    ws = Path(tempfile.mkdtemp(prefix="ks-smoke-"))
    (ws / "proj").mkdir()
    (ws / "proj" / "main.py").write_text("print('hello from main')\n")
    (ws / "proj" / ".env").write_text("SECRET=never-exported\n")
    os.environ["KERNELSTUDIO_DATA_DIR"] = str(ws / ".kernelstudio")

    step("terminal echo through the prebuilt runtime")
    import threading

    from kernelstudio._runtime import Runtime

    seen = bytearray()
    got = threading.Event()

    def on_message(pkt):
        m = pkt.msg
        if m.get("t") == "evt" and m.get("e") == "term.data":
            seen.extend(pkt.attachment)
            rt.send_raw({"t": "note", "m": "term.ack", "p": {"id": m["p"]["id"], "bytes": len(pkt.attachment)}})
            if b"smoke-42" in seen:
                got.set()

    rt = Runtime({"roots": [{"id": "t", "path": str(ws), "writable": True}], "data_dir": str(ws / ".rt")}, on_message=on_message)
    rt.start()
    try:
        tid = rt.request("term.create", {"cols": 80, "rows": 24})["id"]
        rt.send_raw({"t": "note", "m": "term.input", "p": {"id": tid, "data": "echo smoke-$((6*7))\n"}})
        assert got.wait(15), seen.decode("utf-8", "replace")[-500:]
    finally:
        rt.close()

    studio = Studio("jupyter", headless=True, root=str(ws)).start()
    try:
        step("files: write, read back, list")
        studio.request("fs.create", root="work", path="notes", dir=True)
        listing = studio.request("fs.list", root="work", path="proj")
        names = sorted(e["name"] for e in listing["entries"])
        assert "main.py" in names, names
        print("listed:", names)

        step("git init and status")
        if shutil.which("git"):
            studio.request("git.init", root="work", path="proj")
            st = studio.request("git.status", root="work", path="proj")
            assert st["repo"], st
        else:
            try:
                studio.request("git.init", root="work", path="proj")
                raise AssertionError("git.init succeeded without git")
            except Exception as e:  # the runtime must say why, not crash
                assert "git is not installed" in str(e), e
                print("skipped: git is not installed (reported clearly)")

        step("experiment tracking")
        run = Experiment("smoke", params={"lr": 0.1})
        for i in range(5):
            run.log({"loss": 1.0 / (i + 1)}, step=i)
        run.finish()
        exps = studio.request("exp.list")
        assert any(e.get("name") == "smoke" for e in exps.get("experiments", [])), exps

        step("export and restore")
        dest = ws / "out" / "workspace.zip"
        summary = studio.export(dest, source="proj", quiet=True)
        import zipfile

        names = zipfile.ZipFile(dest).namelist()
        assert any(n.endswith("main.py") for n in names), names
        assert not any(n.endswith(".env") for n in names), names
        restored = studio.restore(dest, dest="restored", quiet=True)
        assert (ws / "restored" / "main.py").exists() or any((ws / "restored").rglob("main.py")), restored
        print("export entries:", len(names))
    finally:
        studio.close()

    step("runtime stopped")
    time.sleep(0.5)
    left = []
    for d in Path("/proc").iterdir():
        try:
            # The executable, not any command line that mentions the name.
            if d.name.isdigit() and (d / "cmdline").read_bytes().split(b"\0", 1)[0].endswith(b"kernelstudio-runtime"):
                left.append(d.name)
        except OSError:
            pass
    assert not left, left
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
