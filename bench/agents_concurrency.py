"""Two coding agents at once: Claude Code and Codex CLI launched together.

    python bench/agents_concurrency.py

Both agents run with empty, temporary HOME / CLAUDE_CONFIG_DIR / CODEX_HOME
directories, so they show their first-run (sign-in) screens and never see
your settings or credentials. No prompt is ever sent. Measures time to each
agent's first screen when launched simultaneously, their memory as reported
by the process manager, shell echo latency while both are open, and that
stopping them leaves no process behind. Skips agents that are not installed.
"""

from __future__ import annotations

import json
import os
import re
import statistics
import sys
import tempfile
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import runtime_bench as rb  # noqa: E402

SCREENS = {
    "claude": re.compile(r"Let'?s\s*get\s*started|text\s*style\s*that\s*looks|Auto\s*\(match\s*terminal\)", re.I),
    "codex": re.compile(r"Codex.{0,400}?(sign\s*in|API\s*key|ChatGPT|Welcome)", re.I | re.S),
}
ANSI = re.compile(rb"\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][0-9A-Za-z]|\x1b[=>78]")


def main() -> int:
    ws = Path(tempfile.mkdtemp(prefix="ks-agents-"))
    for d in ("work", "home", "claude", "codex"):
        (ws / d).mkdir()
    # Isolate the agents from the real user configuration.
    os.environ.update(HOME=str(ws / "home"), CLAUDE_CONFIG_DIR=str(ws / "claude"), CODEX_HOME=str(ws / "codex"))
    c = rb.Client(ws)
    c.rt.start()
    result = {"date": time.strftime("%Y-%m-%d")}
    try:
        listed = c.call("agents.list", {})[0]["agents"]
        installed = {a["id"]: a.get("version") for a in listed if a.get("installed")}
        wanted = [a for a in ("claude", "codex") if a in installed]
        result["agents"] = {a: installed[a] for a in wanted}
        if not wanted:
            print(json.dumps({"skipped": "neither Claude Code nor Codex CLI is installed"}))
            return 0
        t0 = time.perf_counter()
        terms = {a: c.call("agents.launch", {"agent": a, "cwd": {"root": "work", "path": ""}, "cols": 120, "rows": 36})[0]["id"] for a in wanted}
        first = {}
        deadline = time.time() + 60
        while time.time() < deadline and len(first) < len(terms):
            time.sleep(0.05)
            with c.cv:
                for a, tid in terms.items():
                    text = ANSI.sub(b"", bytes(c.out.get(tid, b""))).decode("utf-8", "replace")
                    if a not in first and SCREENS[a].search(text):
                        first[a] = round((time.perf_counter() - t0) * 1000)
        result["first_screen_ms_when_launched_together"] = {a: first.get(a, "not seen in 60 s") for a in wanted}
        time.sleep(3)  # let them settle
        procs = c.call("proc.list", {})[0]["processes"]
        mine = {p["label"]: p for p in procs if p.get("state") == "running" and p.get("kind") == "agent"}
        result["agent_processes"] = {k: {"rss_mb": round((v.get("rss_bytes") or 0) / 1e6, 1), "processes": v.get("processes"), "cpu_percent": v.get("cpu_percent")} for k, v in mine.items()}
        result["runtime_rss_mb"] = round(rb.rss_mb(c.rt.pid), 1)
        sh = c.call("term.create", {})[0]["id"]
        time.sleep(0.5)
        lat = rb.echo_latencies(c, sh, 30)
        result["shell_echo_ms_with_agents_open"] = {"median": round(statistics.median(lat), 2), "p90": round(rb.pct(lat, 0.9), 2)}
        c.call("term.close", {"id": sh})
        for tid in terms.values():
            c.call("agents.stop", {"terminal": tid})
        time.sleep(1.5)
        left = [p for p in c.call("proc.list", {})[0]["processes"] if p.get("kind") == "agent" and p.get("state") == "running"]
        result["agents_running_after_stop"] = len(left)
    finally:
        c.rt.close()
    print(json.dumps(result, indent=1))
    return 0 if result.get("agents_running_after_stop", 0) == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
