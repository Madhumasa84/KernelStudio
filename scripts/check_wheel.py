"""Reject development bytecode and verify the release payload against build inputs."""
import sys
import zipfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
with zipfile.ZipFile(sys.argv[1]) as wheel:
    names = wheel.namelist()
    if any("__pycache__/" in n or n.endswith((".pyc", ".pyo")) for n in names):
        sys.exit("Wheel must not ship build-machine bytecode")
    if not any(n.endswith(".data/scripts/kernelstudio-runtime") for n in names):
        sys.exit("Missing runtime")
    for pattern in ("**/*.py", "_kaggle.js", "static/index.js", "static/index.css", "experiments_schema.sql"):
        for path in (root / "python/kernelstudio").glob(pattern):
            name = path.relative_to(root / "python").as_posix()
            if wheel.read(name) != path.read_bytes():
                sys.exit(f"Stale wheel entry {name}")
print("Source and bundled assets match, no local bytecode")
