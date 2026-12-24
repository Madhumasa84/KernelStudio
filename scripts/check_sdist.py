"""Check that the sdist contains the template sources required by include_str!."""
import sys
import tarfile
from pathlib import Path

root = Path(__file__).resolve().parents[1]
templates = root / "crates/ks-runtime/templates"
with tarfile.open(sys.argv[1], "r:gz") as archive:
    members = {m.name.partition("/")[2]: m for m in archive if m.isfile()}
    missing = []
    for path in templates.rglob("*"):
        if not path.is_file() or "__pycache__" in path.parts:
            continue
        rel = path.relative_to(root).as_posix()
        if rel not in members or archive.extractfile(members[rel]).read() != path.read_bytes():
            missing.append(rel)
    if missing:
        sys.exit(f"Missing or different template files in sdist: {sorted(missing)}")
print("All template sources match")
