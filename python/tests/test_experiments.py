import multiprocessing as mp
import sqlite3
import warnings

import pytest

from kernelstudio import Experiment


def test_log_and_finish(tmp_path):
    run = Experiment("rl-training", params={"lr": 0.1}, data_dir=tmp_path, capture_git=False)
    run.log({"epoch": 1, "loss": 0.21, "reward": 120.5})
    run.log({"epoch": 2, "loss": 0.15, "reward": 130.0})
    with warnings.catch_warnings(record=True) as w:
        warnings.simplefilter("always")
        run.log({"note": "text", "bad": float("nan")})
    assert len(w) == 2
    run.log_model("gpt2", revision="abc")
    run.finish()
    con = sqlite3.connect(tmp_path / "experiments.db")
    assert con.execute("SELECT status FROM runs").fetchone()[0] == "completed"
    assert con.execute("SELECT COUNT(*) FROM metrics").fetchone()[0] == 6
    assert con.execute("SELECT MAX(step) FROM metrics").fetchone()[0] == 2
    assert con.execute("SELECT revision FROM artifacts WHERE kind='model'").fetchone()[0] == "abc"
    with pytest.raises(RuntimeError):
        run.log({"x": 1})


def test_context_manager_marks_failures(tmp_path):
    with pytest.raises(ValueError):
        with Experiment("e", data_dir=tmp_path, capture_git=False) as run:
            run.log({"x": 1})
            raise ValueError
    con = sqlite3.connect(tmp_path / "experiments.db")
    assert con.execute("SELECT status FROM runs").fetchone()[0] == "failed"


def _writer(d, i, n):
    run = Experiment("concurrent", run_name=f"w{i}", data_dir=d, capture_git=False)
    for s in range(n):
        run.log({"loss": 1.0 / (s + 1), "i": i}, step=s)
    run.finish()


def test_concurrent_writer_processes(tmp_path):
    ctx = mp.get_context("spawn")
    procs = [ctx.Process(target=_writer, args=(str(tmp_path), i, 2000)) for i in range(4)]
    for p in procs:
        p.start()
    for p in procs:
        p.join(60)
        assert p.exitcode == 0
    con = sqlite3.connect(tmp_path / "experiments.db")
    assert con.execute("SELECT COUNT(*) FROM runs WHERE status='completed'").fetchone()[0] == 4
    assert con.execute("SELECT COUNT(*) FROM metrics").fetchone()[0] == 4 * 2000 * 2


def _opener(paths, barrier, errors):
    from kernelstudio.experiments import connect

    for p in paths:
        barrier.wait()
        try:
            connect(p).close()
        except Exception as e:  # reported to the parent
            errors.put(f"{type(e).__name__}: {e}")


def test_processes_opening_a_new_database_together(tmp_path):
    # Eight processes open each fresh database at the same instant, as
    # training jobs started together do. Switching it to WAL must not fail.
    ctx = mp.get_context("spawn")
    paths = [str(tmp_path / f"db{i}" / "experiments.db") for i in range(15)]
    barrier, errors = ctx.Barrier(8), ctx.Queue()
    procs = [ctx.Process(target=_opener, args=(paths, barrier, errors)) for _ in range(8)]
    for p in procs:
        p.start()
    for p in procs:
        p.join(120)
        assert p.exitcode == 0
    found = []
    while not errors.empty():
        found.append(errors.get(timeout=5))
    assert not found, found


def test_runtime_reads_python_runs(runtime, ws):
    run = Experiment("shared", data_dir=ws / "data", capture_git=False)
    run.log({"loss": 0.5})
    run.finish()
    runs = runtime.request("exp.runs", {"experiment": "shared"})["runs"]
    assert runs[0]["metrics"]["loss"]["last"] == 0.5
    assert runs[0]["env"]["python"]


def test_writes_after_finish_fail_clearly(tmp_path):
    run = Experiment("done", data_dir=tmp_path, capture_git=False)
    run.log({"loss": 1.0})
    run.finish()
    for call in (lambda: run.log({"loss": 0.5}), lambda: run.log_params({"lr": 1}),
                 lambda: run.log_artifact(tmp_path / "x.bin"), lambda: run.log_model("org/model")):
        with pytest.raises(RuntimeError, match="finished"):
            call()
    run.finish()  # idempotent
