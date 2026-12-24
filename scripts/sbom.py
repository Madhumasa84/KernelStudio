"""CycloneDX 1.5 SBOM of what a kernelstudio wheel ships and installs.

    python scripts/sbom.py --python-env /path/to/venv/bin/python [--target x86_64-unknown-linux-gnu] > sbom.cdx.json

Components:
  * Rust crates compiled into the runtime binary (normal and build
    dependencies of ks-runtime for the target platform; no dev-dependencies);
  * npm packages bundled into the frontend (production dependencies only);
  * Python packages installed with the wheel, read from an environment where
    only the wheel (and what pip pulled in for it) is installed.
Needs cargo, pnpm (with frontend/node_modules installed) and that environment.
"""

from __future__ import annotations

import argparse
import datetime
import json
import subprocess
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def rust_packages(target: str) -> list:
    """Third-party crates compiled into the runtime (cargo metadata entries)."""
    meta = json.loads(subprocess.check_output(
        ["cargo", "metadata", "--format-version", "1", "--locked", "--filter-platform", target], cwd=ROOT))
    pkgs = {p["id"]: p for p in meta["packages"]}
    nodes = {n["id"]: n for n in meta["resolve"]["nodes"]}
    start = next(p["id"] for p in meta["packages"] if p["name"] == "ks-runtime")
    seen, stack = set(), [start]
    while stack:
        nid = stack.pop()
        if nid in seen:
            continue
        seen.add(nid)
        for d in nodes[nid]["deps"]:
            if any(k["kind"] in (None, "build") for k in d["dep_kinds"]):
                stack.append(d["pkg"])
    # Workspace crates (no source) are the product itself.
    return sorted((pkgs[i] for i in seen if pkgs[i]["source"] is not None), key=lambda p: (p["name"], p["version"]))


def rust_components(target: str) -> list:
    out = []
    for p in rust_packages(target):
        c = {"type": "library", "name": p["name"], "version": p["version"],
             "purl": f"pkg:cargo/{p['name']}@{p['version']}", "scope": "required"}
        if p.get("license"):
            c["licenses"] = [{"expression": p["license"]}]
        out.append(c)
    return out


def npm_packages() -> dict:
    """Production npm packages bundled into the frontend, by license."""
    return json.loads(subprocess.check_output(["pnpm", "licenses", "list", "--prod", "--json"], cwd=ROOT / "frontend"))


def npm_components() -> list:
    out = []
    for lic, entries in npm_packages().items():
        for e in entries:
            for v in e.get("versions") or [e.get("version")]:
                name = e["name"]
                purl_name = name.replace("@", "%40", 1) if name.startswith("@") else name
                out.append({"type": "library", "name": name, "version": v, "purl": f"pkg:npm/{purl_name}@{v}",
                            "scope": "required", "licenses": [{"expression": lic}] if lic and lic != "Unknown" else []})
    return sorted(out, key=lambda c: (c["name"], c["version"]))


PY_LIST = r"""
import json, importlib.metadata as md
out = []
for d in md.distributions():
    m = d.metadata
    name = m["Name"]
    if not name or name.lower() in ("pip", "setuptools", "wheel", "kernelstudio"):
        continue
    lic = m.get("License-Expression") or ""
    if not lic:
        cls = [c.split(" :: ")[-1] for c in (m.get_all("Classifier") or []) if c.startswith("License :: OSI Approved ::")]
        lic = " OR ".join(cls) or (m.get("License") or "").splitlines()[0][:80] if (cls or m.get("License")) else ""
    out.append({"name": name, "version": d.version, "license": lic})
print(json.dumps(out))
"""


def python_components(python: str) -> list:
    out = []
    for d in sorted(json.loads(subprocess.check_output([python, "-I", "-c", PY_LIST])), key=lambda d: d["name"].lower()):
        c = {"type": "library", "name": d["name"], "version": d["version"],
             "purl": f"pkg:pypi/{d['name'].lower().replace('_', '-')}@{d['version']}", "scope": "required"}
        if d["license"]:
            c["licenses"] = [{"license": {"name": d["license"]}}]
        out.append(c)
    return out


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--python-env", required=True, help="python of an environment with only the wheel installed")
    ap.add_argument("--target", default="x86_64-unknown-linux-gnu")
    a = ap.parse_args()
    version = subprocess.check_output([a.python_env, "-I", "-c", "import kernelstudio; print(kernelstudio.__version__)"], text=True).strip()
    bom = {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "serialNumber": f"urn:uuid:{uuid.uuid4()}",
        "version": 1,
        "metadata": {
            "timestamp": datetime.datetime.now(datetime.timezone.utc).replace(microsecond=0).isoformat(),
            "tools": [{"name": "scripts/sbom.py"}],
            "component": {"type": "application", "name": "kernelstudio", "version": version,
                          "purl": f"pkg:pypi/kernelstudio@{version}", "licenses": [{"expression": "Apache-2.0"}]},
            "properties": [{"name": "kernelstudio:target", "value": a.target}],
        },
        "components": [
            *({**c, "group": "rust-runtime"} for c in rust_components(a.target)),
            *({**c, "group": "frontend-bundle"} for c in npm_components()),
            *({**c, "group": "python-install"} for c in python_components(a.python_env)),
        ],
    }
    json.dump(bom, sys.stdout, indent=1)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
