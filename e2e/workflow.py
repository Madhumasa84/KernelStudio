"""Execute with %run in a fresh, disposable local Jupyter kernel with the wheel installed.

Requires the packages in REQUIREMENTS below and pip. Uses no network.
"""
import hashlib
import json
import os
import shutil
import sqlite3
import time
import zipfile
from pathlib import Path

import nbformat
import kernelstudio

REQUIREMENTS = """numpy
scikit-learn
matplotlib
pyyaml
joblib
nbclient
nbformat
ipykernel
pytest
"""
FILES = {
    "requirements.txt": REQUIREMENTS,
    "README.md": "# Synthetic classification\nRun python run_pipeline.py from this directory.\n",
    "config.yaml": "seed: 42\nepochs: 12\n",
    "src/preprocess.py": '''import numpy as np
from sklearn.datasets import make_classification
from sklearn.model_selection import train_test_split
from sklearn.preprocessing import StandardScaler

def prepare(seed):
    x, y = make_classification(n_samples=600, n_features=8, n_informative=6,
                               n_redundant=0, class_sep=2, random_state=seed)
    np.savetxt("data/dataset.csv", np.column_stack([x,y]), delimiter=",",
               header="a,b,c,d,e,f,g,h,target", comments="")
    return train_test_split(x, y, test_size=0.25, stratify=y, random_state=seed)
''',
    "src/model.py": '''from sklearn.linear_model import SGDClassifier

def model(seed):
    return SGDClassifier(loss="log_loss", random_state=seed, learning_rate="constant", eta0=0.02)
''',
    "src/evaluate.py": '''from sklearn.metrics import accuracy_score, log_loss

def evaluate(model, x, y):
    return {"accuracy": accuracy_score(y, model.predict(x)), "loss": log_loss(y, model.predict_proba(x))}
''',
    "src/train.py": '''from src.model import model
from src.evaluate import evaluate
from sklearn.preprocessing import StandardScaler
from sklearn.pipeline import make_pipeline
from kernelstudio import Experiment
import joblib
import matplotlib.pyplot as plt

def train(cfg, x, test, y, labels):
    scale = StandardScaler().fit(x)
    m = model(cfg["seed"])
    pipeline = make_pipeline(scale, m)
    losses = []
    with Experiment("ks-cpu", params=cfg) as run:
        for epoch in range(cfg["epochs"]):
            m.partial_fit(scale.transform(x), y, classes=[0, 1])
            scores = evaluate(pipeline, test, labels)
            print(epoch, scores)
            run.log(scores, step=epoch)
            losses.append(scores["loss"])
        plt.plot(range(1,len(losses)+1), losses, marker="o")
        plt.xlabel("Epoch")
        plt.ylabel("Validation log loss")
        plt.savefig("outputs/loss.png")
        joblib.dump(pipeline, "outputs/model.joblib")
        run.log_artifact("outputs/model.joblib", kind="checkpoint")
    return scores
''',
    "tests/test_model.py": '''from src.model import model
from src.evaluate import evaluate
import pytest

def test_predictions():
    x = [[-2],[-1],[1],[2]]
    y = [0,0,1,1]
    assert evaluate(model(42).fit(x,y), x,y)["accuracy"] == 1

def test_empty():
    with pytest.raises(ValueError):
        model(42).fit([],[])
''',
    "run_pipeline.py": '''import json
from pathlib import Path
import yaml, nbformat, numpy as np
from nbclient import NotebookClient
from src.preprocess import prepare
from src.train import train

def execute(name):
    nb = nbformat.read("notebooks/" + name + ".ipynb", as_version=4)
    NotebookClient(nb, timeout=90, kernel_name="python3").execute()
    nbformat.write(nb, "outputs/" + name + ".ipynb")

cfg = yaml.safe_load(Path("config.yaml").read_text())
x, test, y, labels = prepare(cfg["seed"])
execute("exploration")
assert json.loads(Path("outputs/inspection.json").read_text())["rows"] == len(y)+len(labels)
scores = train(cfg,x,test,y,labels)
np.savez("outputs/test.npz", x=test, y=labels)
Path("outputs/results.json").write_text(json.dumps(scores))
execute("evaluation")
assert json.loads(Path("outputs/check.json").read_text())["accuracy"] == scores["accuracy"]
''',
}


def notebook(code):
    return nbformat.writes(nbformat.v4.new_notebook(cells=[nbformat.v4.new_code_cell(code)]))


FILES["notebooks/exploration.ipynb"] = notebook('''import numpy as np, json
from pathlib import Path
data = np.loadtxt("data/dataset.csv", skiprows=1, delimiter=",")
assert data.shape == (600,9) and np.isfinite(data).all()
print(data[:3])
Path("outputs/inspection.json").write_text(json.dumps({"rows":len(data), "positive":int(data[:,-1].sum())}))''')
FILES["notebooks/evaluation.ipynb"] = notebook('''import numpy as np, json, joblib
from pathlib import Path
test = np.load("outputs/test.npz")
y = test["y"]
p = joblib.load("outputs/model.joblib").predict_proba(test["x"])
score = {"correct":int((p.argmax(1)==y).sum()), "n":len(y),
         "accuracy":float((p.argmax(1)==y).mean()),
         "loss":float(-np.log(p[np.arange(len(y)),y]).mean())}
print(score)
Path("outputs/check.json").write_text(json.dumps(score))''')


def pipeline(studio, folder):
    cmd = """set -e
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 MPLBACKEND=Agg
python -m pip install --no-index -r requirements.txt
python -m pytest -q
python run_pipeline.py"""
    term = studio.request("term.create", kind="snippet", lang="sh",
                          code="(\n" + cmd + "\n) > pipeline.log 2>&1; echo $? > status",
                          cwd={"root": "work", "path": "ml-project"})
    try:
        for _ in range(600):
            if (folder / "status").exists() and (folder / "status").read_text().strip():
                break
            time.sleep(.5)
        assert (folder / "status").read_text().strip() == "0", (folder / "pipeline.log").read_text()[-1000:]
    finally:
        studio.request("term.close", id=term["id"], confirm=True)
    scores = json.loads((folder / "outputs/results.json").read_text())
    verified = json.loads((folder / "outputs/check.json").read_text())
    assert abs(scores["loss"] - verified["loss"]) < 1e-10
    assert verified["correct"] >= 120 and verified["n"] == 150
    return verified


def run():
    root = Path.cwd()
    assert "KERNELSTUDIO_DATA_DIR" not in os.environ
    s = kernelstudio.Studio("jupyter", headless=True).start()
    try:
        folder = root / "ml-project"
        for sub in ["", "/data", "/src", "/tests", "/notebooks", "/outputs"]:
            s.request("fs.create", root="work", path="ml-project" + sub, dir=True)
        for path, content in FILES.items():
            s.request("fs.write", root="work", path="ml-project/" + path, content=content)
        marker = os.urandom(20).hex()
        s.request("fs.write", root="work", path="ml-project/.env", content="API_KEY=" + marker)
        result = pipeline(s, folder)
        assert marker not in json.dumps(s.diagnostics())
        archive = root / "snapshot.zip"
        s.export(archive, source=folder, include_optional=["outputs/*"], exclude=["status", "pipeline.log"], quiet=True)
        with zipfile.ZipFile(archive) as z:
            assert z.testzip() is None
            m = json.loads(z.read("kernelstudio-manifest.json"))
            assert "requirements.txt" in m["dependencies"] and "pip_freeze" in m["included"]
            assert all(marker.encode() not in z.read(n) for n in z.namelist())
            for f in m["files"]:
                assert hashlib.sha256(z.read("files/"+f["path"])).hexdigest() == f["sha256"]
            assert "files/outputs/model.joblib" in z.namelist() and "files/.env" not in z.namelist()
    finally:
        s.close()
    fresh = root / "fresh"
    fresh.mkdir()
    shutil.copy(archive, fresh)
    s = kernelstudio.Studio("jupyter", root=str(fresh), headless=True).start()
    try:
        restored = s.restore("snapshot.zip", "ml-project", quiet=True)
        assert not restored["errors"] and restored["extras"]["experiments"]["runs_added"] == 1
        with sqlite3.connect(fresh / ".kernelstudio/experiments.db") as db:
            assert db.execute("SELECT count(*) FROM metrics").fetchone()[0] == 24
            uri = db.execute("SELECT uri FROM artifacts WHERE kind='checkpoint'").fetchone()[0]
            result["reference_rebased"] = uri.startswith(str(fresh))
        assert pipeline(s, fresh / "ml-project") == {k:v for k,v in result.items() if k != "reference_rebased"}
        result.update(restored_files=restored["written"], hashes_checked=len(m["files"]),
                      metrics_restored=24, dependencies=m["dependencies"], rerun=True)
        Path("workflow.json").write_text(json.dumps(result, indent=2))
    finally:
        s.close()


if __name__ == "__main__":
    run()
