import json
import os
import subprocess
import sys
from pathlib import Path

import pytest


def run(adapter, op, args):
    env = {"PATH": "/usr/bin:/bin"}
    # Like conftest.py: the source tree, unless the installed wheel is under test.
    if os.environ.get("KERNELSTUDIO_TEST_INSTALLED") != "1":
        env["PYTHONPATH"] = str(Path(__file__).parents[1])
    p = subprocess.run([sys.executable, "-m", "kernelstudio.adapters", adapter, op], input=json.dumps(args).encode(),
                       capture_output=True, timeout=60, env=env)
    lines = [json.loads(l) for l in p.stdout.decode().splitlines() if l.strip()]
    return lines[-1]


def test_unknown_operation_is_refused():
    assert run("os", "system", {})["code"] == "bad_request"


def test_parquet_preview(tmp_path):
    pa = pytest.importorskip("pyarrow")
    import pyarrow.parquet as pq

    t = pa.table({"x": list(range(1000)), "name": [f"n{i}" for i in range(1000)]})
    pq.write_table(t, tmp_path / "d.parquet", row_group_size=300)
    r = run("data", "parquet_preview", {"file_path": str(tmp_path / "d.parquet"), "limit": 5})
    assert r["type"] == "result"
    d = r["data"]
    assert d["total_rows"] == 1000 and len(d["rows"]) == 5
    assert d["columns"][0]["min"] == 0 and d["columns"][0]["max"] == 999


def test_kaggle_status_never_reveals_credentials(monkeypatch):
    r = run("kaggle", "status", {})
    assert r["type"] == "result"
    assert set(r["data"]["credentials"]) == {"env", "file"}


def test_license_is_always_text():
    from kernelstudio.adapters.hub import _license

    class Listed:
        card_data = {"license": ["mit", "apache-2.0"]}
        tags = []

    class Tagged:
        card_data = None
        tags = ["license:other"]

    class Unstated:
        card_data = None
        tags = ["region:us"]

    assert _license(Listed()) == "mit, apache-2.0"
    assert _license(Tagged()) == "other"
    assert _license(Unstated()) is None


def test_install_hint_names_the_extra_and_the_python_floor():
    from kernelstudio.adapters import install_hint

    assert install_hint("data", (3, 12)) == "Install it with: pip install 'kernelstudio[data]'"
    old = install_hint("hub", (3, 10))
    assert "Python 3.11 or newer" in old and "this one is 3.10" in old and "kernelstudio[hub]" in old
