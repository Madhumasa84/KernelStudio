import os
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]

# KERNELSTUDIO_TEST_INSTALLED=1 tests the installed package (a wheel, with its
# bundled runtime) instead of the source tree and a local cargo build.
if os.environ.get("KERNELSTUDIO_TEST_INSTALLED") != "1":
    sys.path.insert(0, str(REPO / "python"))
    if "KERNELSTUDIO_RUNTIME" not in os.environ:
        for profile in ("debug", "release"):
            b = REPO / "target" / profile / "kernelstudio-runtime"
            if b.exists():
                os.environ["KERNELSTUDIO_RUNTIME"] = str(b)
                break


@pytest.fixture
def ws(tmp_path):
    (tmp_path / "work").mkdir()
    (tmp_path / "input" / "ds").mkdir(parents=True)
    (tmp_path / "input" / "ds" / "train.csv").write_text("a,b\n1,2\n")
    return tmp_path


@pytest.fixture
def runtime(ws):
    from kernelstudio._runtime import Runtime

    rt = Runtime({
        "roots": [
            {"id": "work", "path": str(ws / "work"), "writable": True, "label": "Work"},
            {"id": "input", "path": str(ws / "input"), "writable": False, "label": "Input"},
        ],
        "data_dir": str(ws / "data"),
        "python": sys.executable,
        "provider": {"name": "test"},
    })
    rt.start()
    yield rt
    rt.close()
