"""Live check of Git remote operations through the runtime: clone a tiny public
repository over HTTPS, pull it, and push a new repository to a local bare
remote. No credentials are used and nothing is written to any remote server.

Run from the repository root, in an environment with the wheel installed:

    python scripts/live_git.py > docs/evidence/git-remote-DATE.json
"""
import json, os, shutil, subprocess, tempfile, time
from pathlib import Path

tmp = Path(tempfile.mkdtemp(prefix="ks-git-"))
work = tmp / "work"
work.mkdir()
home = tmp / "home"
home.mkdir()
os.environ.update(HOME=str(home), GIT_CONFIG_NOSYSTEM="1", GIT_AUTHOR_NAME="KS Test", GIT_AUTHOR_EMAIL="ks@example.invalid",
                  GIT_COMMITTER_NAME="KS Test", GIT_COMMITTER_EMAIL="ks@example.invalid")
from kernelstudio import Studio  # noqa: E402

s = Studio("jupyter", headless=True, root=str(work)).start()
out = {"date": time.strftime("%Y-%m-%d"), "kernelstudio": __import__("kernelstudio").__version__}


def wait_term(tid, limit=120):
    t0 = time.time()
    while time.time() - t0 < limit:
        ts = {t["id"]: t for t in s.request("term.list")["terminals"]}
        if tid in ts and ts[tid]["state"] == "exited":
            return ts[tid]
        if tid not in ts:
            return {"state": "gone"}
        time.sleep(0.3)
    raise TimeoutError


try:
    rid = next(r for r in s.provider.workspace_roots() if r.writable).id
    out["root_id"] = rid
    try:
        s.request("git.clone", root=rid, url="https://github.com/octocat/Hello-World.git")
    except Exception as e:
        out["clone_without_confirm"] = str(e)[:120]
    r = s.request("git.clone", root=rid, url="https://github.com/octocat/Hello-World.git", confirm=True)
    t = wait_term(r["terminal"]["id"])
    out["clone"] = {"exit_code": t.get("exit_code"), "kind": r["terminal"]["kind"]}
    st = s.request("git.status", root=rid, path="Hello-World")
    out["clone_status"] = {"repo": st.get("repo"), "branch": st.get("branch"), "files": len(st.get("files", []))}
    r = s.request("git.pull", root=rid, path="Hello-World", confirm=True)
    t = wait_term(r["terminal"]["id"])
    out["pull"] = {"exit_code": t.get("exit_code")}
    # push to a local bare repository
    bare = tmp / "remote.git"
    subprocess.run(["git", "init", "-q", "--bare", str(bare)], check=True)
    s.request("fs.create", root=rid, path="proj", dir=True)
    s.request("git.init", root=rid, path="proj")
    s.request("fs.create", root=rid, path="proj/a.txt")
    s.request("git.stage", root=rid, path="proj", paths=["a.txt"])
    s.request("git.commit", root=rid, path="proj", message="first")
    subprocess.run(["git", "-C", str(work / "proj"), "remote", "add", "origin", str(bare)], check=True)
    try:
        s.request("git.push", root=rid, path="proj")
    except Exception as e:
        out["push_without_confirm"] = str(e)[:120]
    r = s.request("git.push", root=rid, path="proj", confirm=True)
    t = wait_term(r["terminal"]["id"])
    log = subprocess.run(["git", "--git-dir", str(bare), "log", "--oneline", "--all"], capture_output=True, text=True).stdout.strip()
    out["push"] = {"exit_code": t.get("exit_code"), "argv": r["terminal"]["argv"], "bare_log": log}
    st = s.request("git.status", root=rid, path="proj")
    out["push_status"] = st.get("branch")
finally:
    out["close"] = s.close()
    shutil.rmtree(tmp, ignore_errors=True)
print(json.dumps(out, indent=1, default=str))
