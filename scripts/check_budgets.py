"""Fail when a build artifact exceeds its size budget (docs/PERFORMANCE.md).

    python scripts/check_budgets.py frontend           # after `pnpm run build`
    python scripts/check_budgets.py wheel dist/*.whl   # after building wheels

Sizes are deterministic, so CI enforces them. Timing budgets are measured
with bench/ on a known machine instead (CI runners vary too much).
"""

from __future__ import annotations

import gzip
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
KB = 1000  # Vite reports kB = 1000 bytes
BUDGETS = {
    "index.js": (1750 * KB, 560 * KB),
    "index.css": (60 * KB, 15 * KB),
}
WHEEL_MAX = 6_000_000


def check_frontend() -> list:
    errors = []
    static = ROOT / "python" / "kernelstudio" / "static"
    for name, (raw_max, gz_max) in BUDGETS.items():
        data = (static / name).read_bytes()
        raw, gz = len(data), len(gzip.compress(data, 9))
        print(f"{name}: {raw / KB:.1f} kB (budget {raw_max / KB:.0f}), gzip {gz / KB:.1f} kB (budget {gz_max / KB:.0f})")
        if raw > raw_max or gz > gz_max:
            errors.append(f"{name} is over budget")
    return errors


def check_wheels(paths) -> list:
    errors = []
    for p in map(Path, paths):
        size = p.stat().st_size
        print(f"{p.name}: {size / 1e6:.2f} MB (budget {WHEEL_MAX / 1e6:.1f})")
        if size > WHEEL_MAX:
            errors.append(f"{p.name} is over budget")
    return errors


def main(argv) -> int:
    if not argv or argv[0] not in ("frontend", "wheel"):
        print(__doc__)
        return 2
    errors = check_frontend() if argv[0] == "frontend" else check_wheels(argv[1:])
    for e in errors:
        print("error:", e, file=sys.stderr)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
