"""Platform feasibility checks, for validating KernelStudio on a notebook platform.

Used by ``notebooks/feasibility_*.ipynb``::

    import kernelstudio
    from kernelstudio import feasibility

    studio = kernelstudio.launch()
    # ... wait until the IDE shows "Connected", then in a new cell:
    report = feasibility.run(studio, agents=["claude", "codex"])
    feasibility.close(studio, report)       # stop everything, check nothing is left
    feasibility.save(report)

Every check runs through the same runtime as the IDE. Each result is
``passed``, ``failed`` or ``skipped`` (with the reason). The checks work in a
temporary folder that is removed afterwards. Agents are only launched when
named, never receive a prompt, and are stopped again. The report contains
no environment variables, user names or credentials.
"""

from __future__ import annotations

import json
import os
import platform
import shutil
import sys
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional

from ._version import __version__

FOLDER = ".kernelstudio-feasibility"


def _redact(text: str) -> str:
    home = os.path.expanduser("~")
    return text.replace(home, "~") if home and home != "/" else text


class _Report:
    def __init__(self) -> None:
        self.checks: Dict[str, Dict[str, Any]] = {}

    def check(self, name: str, fn: Callable[[], Any]) -> Any:
        t0 = time.perf_counter()
        try:
            out = fn()
            status, detail = ("skipped", out[1]) if isinstance(out, tuple) and out and out[0] == "skip" else ("passed", out)
        except Exception as e:  # recorded, never raised: the report is the result
            code = getattr(e, "code", None)
            status, detail = "failed", {"error": f"{type(e).__name__}: {_redact(str(e))}", **({"code": code} if code else {})}
        self.checks[name] = {"status": status, "ms": round((time.perf_counter() - t0) * 1000, 1), "detail": detail}
        return detail if status == "passed" else None


def _wait(pred: Callable[[], Any], timeout: float, step: float = 0.1) -> Any:
    end = time.monotonic() + timeout
    while True:
        v = pred()
        if v or time.monotonic() > end:
            return v
        time.sleep(step)


def run(studio=None, *, agents: Iterable[str] = (), network: bool = False, close: bool = False) -> Dict[str, Any]:
    """Run the checks and return the report.

    ``agents``: agent ids to launch briefly (e.g. ``["claude", "codex"]``).
    ``network``: also test outbound internet access.
    ``close``: finally close the session and check that no process is left.
    """
    from . import current
    from .experiments import Experiment

    studio = studio or current()
    studio.start()
    rep = _Report()
    p = studio.provider
    roots = p.workspace_roots()
    work = next((r for r in roots if r.writable), None)
    folder = f"{FOLDER}-{uuid.uuid4().hex[:8]}"
    features = {k: f.enabled for k, f in p.features().items()}

    def req(method: str, timeout: float = 60, **params: Any) -> Any:
        return studio.request(method, timeout=timeout, **params)

    # -- environment and transport ----------------------------------------
    rep.check("environment", lambda: {
        "provider": p.name,
        "detected": p.detect(),
        "kernelstudio": __version__,
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "libc": " ".join(platform.libc_ver()),
        "cpus_visible": os.cpu_count(),
        "tools": {t: bool(shutil.which(t)) for t in ("git", "node", "npm", "bash", "nvidia-smi")},
    })
    rep.check("capabilities", lambda: {
        "features": {k: {"enabled": f.enabled, "reason": f.reason} for k, f in p.features().items()},
        "roots": [{"id": r.id, "path": _redact(r.path), "writable": r.writable} for r in roots],
        "persistence": p.capabilities().get("persistence"),
        "limitations": p.capabilities().get("limitations"),
    })

    def runtime_check():
        w = studio.runtime.welcome or {}
        lat = []
        for _ in range(20):
            t0 = time.perf_counter()
            req("session.ping")
            lat.append((time.perf_counter() - t0) * 1000)
        lat.sort()
        return {"protocol": w.get("protocol"), "runtime": w.get("runtime"), "ping_ms_median": round(lat[10], 2), "ping_ms_max": round(lat[-1], 2)}

    rep.check("runtime", runtime_check)

    def frontend_check():
        st = studio.frontend_status()
        if not st["displayed"]:
            return ("skip", "The IDE was not displayed (headless session).")
        if not st["connected"] or not st.get("from_frontend") or not st.get("confirmed"):
            raise AssertionError(
                "The IDE has not confirmed receipt of a runtime reply yet. Run this cell again after the IDE shows "
                f"'Connected' (widget messages arrive between cell executions). Status: {st}")
        return st

    rep.check("frontend_transport", frontend_check)

    if work is None:
        rep.checks["files"] = {"status": "failed", "ms": 0, "detail": {"error": "no writable workspace root"}}
        return _finish(rep, studio, close)
    base = Path(work.path) / folder

    # -- files ----------------------------------------------------------------
    def files_check():
        req("fs.create", root=work.id, path=folder, dir=True)
        w = req("fs.write", root=work.id, path=f"{folder}/hello.txt", content="hello\n")
        assert (base / "hello.txt").read_text() == "hello\n", "content on disk differs"
        names = [e["name"] for e in req("fs.list", root=work.id, path=folder)["entries"]]
        assert "hello.txt" in names, names
        req("fs.move", root=work.id, path=f"{folder}/hello.txt", to_path=f"{folder}/renamed.txt")
        conflict = None
        try:
            req("fs.write", root=work.id, path=f"{folder}/renamed.txt", content="x", expected_revision="0-0-0.0")
        except Exception as e:
            conflict = getattr(e, "code", None)
        assert conflict == "conflict", f"stale revision was not refused ({conflict})"
        escape = None
        try:
            req("fs.list", root=work.id, path="../../../../../../etc")
        except Exception as e:
            escape = getattr(e, "code", None)
        assert escape == "outside_workspace", f"traversal not refused ({escape})"
        ro = next((r for r in roots if not r.writable), None)
        ro_result = None
        if ro is not None:
            try:
                req("fs.write", root=ro.id, path=f"{FOLDER}-probe.txt", content="x")
                ro_result = "WRITABLE"
            except Exception as e:
                ro_result = getattr(e, "code", None)
            assert ro_result == "read_only", f"read-only root {ro.id} accepted a write ({ro_result})"
        return {"revision": w["revision"], "read_only_root": ro.id if ro else None, "read_only_refused": ro_result == "read_only" if ro else None}

    rep.check("files", files_check)

    # -- terminal -------------------------------------------------------------
    def terminal_check():
        if not features.get("terminal"):
            return ("skip", p.features()["terminal"].reason)
        t0 = time.perf_counter()
        t = req("term.create", name="feasibility", cwd={"root": work.id, "path": folder})
        out = base / "term.txt"
        studio.runtime.send_raw({"t": "note", "m": "term.input",
                                 "p": {"id": t["id"], "data": f"printf 'KS-%s\\n' $((6*7)) > term.txt; tty >> term.txt\r"}})
        # Two commands, two lines: wait for both (tty runs after printf).
        ok = _wait(lambda: out.is_file() and len(out.read_text().splitlines()) >= 2, 15)
        ms = round((time.perf_counter() - t0) * 1000)
        lines = out.read_text().splitlines() if out.is_file() else []
        req("term.close", id=t["id"], confirm=True)
        assert ok and lines[0] == "KS-42", "the shell did not run the command within 15 s"
        return {"shell_ms": ms, "pty": lines[1].startswith("/dev/pts/")}

    rep.check("terminal", terminal_check)

    # -- git ------------------------------------------------------------------
    def git_check():
        if not features.get("git"):
            return ("skip", p.features()["git"].reason)
        s = req("git.init", root=work.id, path=folder)
        return {"branch": s.get("branch"), "files": len(s.get("files") or [])}

    rep.check("git", git_check)

    # -- resources ------------------------------------------------------------
    def resources_check():
        s = req("res.snapshot")["sample"]
        return {"cpu": s.get("cpu"), "memory": s.get("memory"), "gpu": s.get("gpu"),
                "disk": [{k: d.get(k) for k in ("label", "total", "free")} for d in s.get("disk") or []]}

    rep.check("resources", resources_check)

    # -- agents ---------------------------------------------------------------
    def agents_list():
        listed = req("agents.list", timeout=120)["agents"]
        return {a["id"]: a.get("version") if a.get("installed") else None for a in listed}

    installed = rep.check("agents_detected", agents_list) or {}
    for agent in agents:
        rep.check(f"agent_{agent}", lambda agent=agent: _agent_check(req, features, p, work, folder, agent, installed))

    # -- experiments, export, network ----------------------------------------
    def experiments_check():
        run = Experiment("kernelstudio-feasibility", data_dir=p.data_dir(), capture_git=False)
        for i in range(5):
            run.log({"loss": 1 / (i + 1)})
        run.finish()
        names = [e.get("name") for e in req("exp.list").get("experiments", [])]
        req("exp.delete_run", run_id=run.id, confirm=True)  # leave the user's runs as they were
        assert "kernelstudio-feasibility" in names, names
        return {"run_logged_and_removed": run.id[:8], "database": _redact(str(p.data_dir() / "experiments.db"))}

    rep.check("experiments", experiments_check)

    def export_check():
        (base / ".env").write_text("TOKEN=not-a-real-secret\n")
        plan = studio.export_plan(source=folder)  # relative: the primary writable root
        status = {f["path"].rsplit("/", 1)[-1]: f["status"] for f in plan.get("files", [])}
        assert status.get(".env") in ("blocked", "secret"), status
        return {"files": len(status), ".env": status.get(".env")}

    rep.check("export_excludes_credentials", export_check)

    if network:
        def network_check():
            if p.diagnostics(network=True)["internet"] is not True:
                raise ConnectionError("Cannot reach pypi.org on TCP port 443")
            return {"internet": True}

        rep.check("network", network_check)

    def cleanup():
        req("fs.delete", root=work.id, path=folder, confirm=True)
        assert not base.exists(), f"{folder} is still there"
        return {"removed": folder}

    rep.check("cleanup", cleanup)
    return _finish(rep, studio, close)


def _agent_check(req, features, p, work, folder, agent, installed) -> Any:
    if not features.get("agents"):
        return ("skip", p.features()["agents"].reason)
    if not installed.get(agent):
        return ("skip", f"{agent} is not installed (install it from the agents panel, then run the check again)")
    t0 = time.perf_counter()
    t = req("agents.launch", agent=agent, cwd={"root": work.id, "path": folder}, cols=120, rows=36)

    def alive() -> bool:
        return any(x.get("pid") == t["pid"] and x.get("state") == "running" for x in req("proc.list")["processes"])

    time.sleep(5)  # long enough to crash at startup if it is going to
    running = alive()
    sess = req("agents.sessions").get("sessions", [])
    req("agents.stop", terminal=t["id"])
    stopped = _wait(lambda: not alive(), 10, 0.5)
    assert running, f"{agent} exited within 5 s of launch"
    assert stopped, f"{agent} was still running after stop"
    return {"version": installed[agent], "running_after_5s": running, "sessions": len(sess),
            "stopped": bool(stopped), "ms": round((time.perf_counter() - t0) * 1000)}


def _close_check(studio) -> Dict[str, Any]:
    pid = studio.runtime.pid
    children = [x["pid"] for x in studio.request("proc.list")["processes"] if x.get("state") == "running"]
    code = studio.close()
    gone = _wait(lambda: not any(Path(f"/proc/{q}").exists() and not _zombie(q) for q in [pid, *children]), 10)
    assert gone, "processes were left running after close"
    return {"exit_code": code, "processes_checked": 1 + len(children)}


def _counts(checks: Dict[str, Dict[str, Any]]) -> Dict[str, int]:
    return {s: sum(1 for c in checks.values() if c["status"] == s) for s in ("passed", "failed", "skipped")}


def _finish(rep: _Report, studio, close: bool) -> Dict[str, Any]:
    if close:
        rep.check("close_and_cleanup", lambda: _close_check(studio))
    return {
        "kind": "kernelstudio-feasibility",
        "version": 1,
        "kernelstudio": __version__,
        "provider": studio.provider.name,
        "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "summary": _counts(rep.checks),
        "checks": rep.checks,
    }


def close(studio, report: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Close the session, check that no process is left, and add the result
    to ``report`` (if given). Returns the check's result."""
    rep = _Report()
    rep.check("close_and_cleanup", lambda: _close_check(studio))
    result = rep.checks["close_and_cleanup"]
    if report is not None:
        report["checks"]["close_and_cleanup"] = result
        report["summary"] = _counts(report["checks"])
    return result


def _zombie(pid: int) -> bool:
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z"
    except OSError:
        return False


def save(report: Dict[str, Any], path: Optional[str] = None) -> Path:
    """Write the report as JSON (default: ``kernelstudio-feasibility-<provider>.json``)."""
    out = Path(path or f"kernelstudio-feasibility-{report['provider']}.json")
    out.write_text(json.dumps(report, indent=1, default=str) + "\n")
    return out


def summary(report: Dict[str, Any]) -> str:
    """A short text table of the results."""
    lines = [f"KernelStudio {report['kernelstudio']} on {report['provider']}: "
             + ", ".join(f"{v} {k}" for k, v in report["summary"].items())]
    for name, c in report["checks"].items():
        why = ""
        if c["status"] != "passed":
            d = c["detail"]
            why = " - " + (d.get("error") if isinstance(d, dict) else str(d))
        lines.append(f"  {c['status']:<8} {name}{why}")
    return "\n".join(lines)


__all__: List[str] = ["run", "close", "save", "summary"]
