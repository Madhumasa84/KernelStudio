"""Check that every place that states the version agrees.

    python scripts/check_version.py [TAG]

Cargo.toml (workspace.package.version) is the source of truth; maturin turns
it into the wheel version (0.1.0-rc.1 -> 0.1.0rc1). The frontend's
package.json and the source-checkout fallback in _version.py must match it,
and so must TAG (v<cargo version>) when given.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def pep440(v: str) -> str:
    return re.sub(r"-(a|b|rc)\.?(\d+)$", r"\1\2", v.replace("-alpha.", "-a.").replace("-beta.", "-b."))


def main(argv) -> int:
    cargo = re.search(r'^\[workspace\.package\]\s*\nversion = "([^"]+)"', (ROOT / "Cargo.toml").read_text(), re.M).group(1)
    found = {
        "frontend/package.json": json.loads((ROOT / "frontend/package.json").read_text())["version"],
        "python/kernelstudio/_version.py": re.search(r'__version__ = "([^"]+)"', (ROOT / "python/kernelstudio/_version.py").read_text()).group(1),
    }
    want = {"frontend/package.json": cargo, "python/kernelstudio/_version.py": pep440(cargo)}
    errors = [f"{k} says {found[k]}, expected {want[k]}" for k in found if found[k] != want[k]]
    if argv and argv[0] != f"v{cargo}":
        errors.append(f"tag {argv[0]} does not match v{cargo}")
    for e in errors:
        print("error:", e, file=sys.stderr)
    if not errors:
        print(f"version {cargo} (Python {pep440(cargo)}) is consistent")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
