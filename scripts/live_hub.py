"""Live check of the model and dataset managers against the public Hugging Face Hub.

Runs through the runtime exactly as the UI does (adapter.query / jobs.*), with a
throwaway HF_HOME and no token. Prints one JSON summary.

Run from the repository root, in an environment with the wheel installed:

    python scripts/live_hub.py > docs/evidence/huggingface-DATE.json
"""
import json, os, sys, tempfile, time, shutil
from pathlib import Path

tmp = Path(tempfile.mkdtemp(prefix="ks-hub-"))
os.environ["HF_HOME"] = str(tmp / "hf")
os.environ.pop("HF_TOKEN", None)
os.environ.pop("HUGGING_FACE_HUB_TOKEN", None)
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
(tmp / "work").mkdir()

from kernelstudio import Studio  # noqa: E402

out = {"date": time.strftime("%Y-%m-%d"), "kernelstudio": __import__("kernelstudio").__version__}
s = Studio("jupyter", headless=True, root=str(tmp / "work")).start()


def q(op, adapter="hub", confirm=False, **args):
    p = {"adapter": adapter, "op": op, "args": args}
    if confirm:
        p["confirm"] = True
    return s.request("adapter.query", timeout=180, **p)


def err(fn):
    try:
        fn()
        return None
    except Exception as e:  # RuntimeError from the runtime carries the code
        return f"{type(e).__name__}: {e}"[:200]


def wait_job(jid, limit=600, cancel_after_bytes=None):
    t0 = time.time()
    seen = []
    while time.time() - t0 < limit:
        jobs = {j["id"]: j for j in s.request("jobs.list")["jobs"]}
        j = jobs[jid]
        seen.append(j.get("progress"))
        if cancel_after_bytes is not None and j["state"] == "running":
            done = (j.get("progress") or {}).get("bytes") or 0
            if done >= cancel_after_bytes:
                s.request("jobs.cancel", id=jid)
                cancel_after_bytes = None
        if j["state"] != "running":
            return j, seen
        time.sleep(0.5)
    raise TimeoutError(jid)


try:
    t = time.time()
    res = q("search", query="tiny-random-bert", limit=5)
    out["model_search"] = {"n": len(res), "first": res[0] if res else None, "ms": round((time.time() - t) * 1000)}
    out["task_search"] = {t: [m["id"] for m in q("search", task=t, limit=3)] for t in ("feature-extraction", "image-classification", "image-text-to-text", "robotics")}
    repo = "hf-internal-testing/tiny-random-BertModel"
    info = q("info", repo_id=repo)
    out["model_info"] = {k: v for k, v in info.items() if k != "files"}
    out["model_info"]["file_count"] = len(info.get("files", []))
    out["download_without_confirm"] = err(lambda: s.request("jobs.start", adapter="hub", op="download", args={"repo_id": repo}))
    job = s.request("jobs.start", adapter="hub", op="download", args={"repo_id": repo, "estimated_bytes": info.get("total_size")}, confirm=True)
    j, seen = wait_job(job["id"])
    files = sorted(p.name for p in Path(j["result"]["path"]).iterdir()) if j.get("result") else []
    out["model_download"] = {"state": j["state"], "ignored": (j.get("result") or {}).get("ignored"), "files": files,
                             "progress_samples": len([x for x in seen if x]), "last_progress": seen[-1], "error": j.get("error")}
    c = q("cache")
    out["cache"] = {"repos": [(r["repo_id"], r["size_on_disk"]) for r in c["repos"]], "size": c["size_on_disk"]}
    out["remove_without_confirm"] = err(lambda: q("remove", repo_id=repo))
    out["remove"] = q("remove", confirm=True, repo_id=repo)
    out["cache_after_remove"] = [r["repo_id"] for r in q("cache")["repos"]]
    out["token_status"] = q("token_status")
    out["gated_info"] = {k: v for k, v in q("info", repo_id="meta-llama/Llama-3.1-8B").items() if k in ("gated", "license", "repo_id")}
    gj = s.request("jobs.start", adapter="hub", op="download", args={"repo_id": "meta-llama/Llama-3.1-8B", "allow_patterns": ["config.json"]}, confirm=True)
    g, _ = wait_job(gj["id"], 120)
    out["gated_download"] = {"state": g["state"], "error": g.get("error")}
    # cancellation of a larger download
    cj = s.request("jobs.start", adapter="hub", op="download", args={"repo_id": "openai-community/gpt2", "allow_patterns": ["model.safetensors"], "estimated_bytes": 548105171}, confirm=True)
    c_, seen = wait_job(cj["id"], 300, cancel_after_bytes=5_000_000)
    time.sleep(6)
    procs = s.request("proc.list")
    out["cancel"] = {"state": c_["state"], "max_bytes": max(((x or {}).get("bytes") or 0) for x in seen),
                     "job_processes": [{k: p.get(k) for k in ("label", "state", "exit_code", "signal")}
                                       for p in procs.get("processes", []) if p.get("kind") == "job"]}
    # datasets
    ds = q("dataset_search", query="imdb", limit=5)
    out["dataset_search"] = {"n": len(ds), "first": ds[0]["id"] if ds else None}
    di = q("dataset_info", repo_id="stanfordnlp/imdb")
    out["dataset_info"] = {k: v for k, v in di.items() if k != "files"}
    pv = q("hf_preview", adapter="data", repo_id="stanfordnlp/imdb")
    out["dataset_preview"] = {"columns": pv["columns"], "rows": len(pv["rows"]), "split": pv["split"], "first_row": [str(c)[:60] for c in pv["rows"][0]]}
    dj = s.request("jobs.start", adapter="hub", op="dataset_download", args={"repo_id": "stanfordnlp/imdb", "allow_patterns": ["README.md"]}, confirm=True)
    d, _ = wait_job(dj["id"])
    out["dataset_download"] = {"state": d["state"], "files": sorted(p.name for p in Path(d["result"]["path"]).rglob("*") if p.is_file()) if d.get("result") else None, "error": d.get("error")}
    out["not_allowed_op"] = err(lambda: q("snapshot_download"))
finally:
    out["close"] = s.close()
    shutil.rmtree(tmp, ignore_errors=True)
print(json.dumps(out, indent=1, default=str))
