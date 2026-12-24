"""Copy the 0.1.0rc2 evidence from the scratchpad into the repo, sanitized.

Keeps docs/evidence/rc2-2026-12-14/audit/ (written earlier) and README.md;
rewrites everything else.
"""
import getpass, hashlib, json, os, re, shutil, subprocess, sys
from pathlib import Path

# Run from the repository root. Private values are read from the machine,
# so this script, which is kept with the evidence, names none of them.
S = Path(__file__).resolve().parents[1]   # the scratchpad: tools/ is inside it
REPO = Path.cwd()
HOME = str(Path.home())
USER = getpass.getuser()
TMP = f"/tmp/claude-{os.getuid()}"
EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
OUT = REPO / "docs/evidence/rc2-2026-12-14"
HOST = os.uname().nodename
KEEP = {"audit", "README.md"}

SUBS = [
    (re.compile(re.escape(str(S)) + r"/(run|e2e)-[A-Za-z0-9.-]+"), "<e2e-fixture>"),
    (re.compile(re.escape(str(S))), "<scratch>"),
    (re.compile(re.escape(str(REPO))), "<repo>"),
    (re.compile(re.escape(HOME)), "<home>"),
    (re.compile(re.escape(TMP)), "<tmp>"),
    (re.compile(re.escape(HOST)), "<host>"),
    (re.compile(r"\b" + re.escape(USER) + r"\b"), "<user>"),
    (EMAIL, "<email>"),
    (re.compile(r"(token=)[A-Za-z0-9]{8,}"), r"\1<redacted>"),
    (re.compile(r"(Authorization: token )[A-Za-z0-9]+"), r"\1<redacted>"),
    (re.compile(r"(--IdentityProvider\.token=)\S+"), r"\1<redacted>"),
]


def clean(text):
    for rx, rep in SUBS:
        text = rx.sub(rep, text)
    return text


def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


def copy_text(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    dst.write_text(clean(Path(src).read_text(errors="replace")))


def copy_bin(src, dst):
    dst.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(src, dst)


def copy_dir(src, dst):
    for f in sorted(Path(src).rglob("*")):
        if not f.is_file():
            continue
        target = dst / f.relative_to(src)
        if f.suffix in (".png", ".webm", ".jpg"):
            copy_bin(f, target)
        else:
            copy_text(f, target)


def json_lines(path):
    rows = []
    for line in Path(path).read_text(errors="replace").splitlines():
        line = line.strip()
        if line.startswith("{"):
            try:
                rows.append(json.loads(line))
            except ValueError:
                pass
    return rows


OUT.mkdir(parents=True, exist_ok=True)
for p in OUT.iterdir():
    if p.name not in KEEP:
        shutil.rmtree(p) if p.is_dir() else p.unlink()

# Latency: development matrix (rc1 package vs the source with the fix).
lat = OUT / "latency"
for f in sorted((S / "matrix").glob("m-*.json")):
    copy_text(f, lat / "development" / f.name.replace("m-", ""))
summary = {"development": {}, "repro": {}}
for f in sorted((S / "matrix").glob("m-*.json")):
    d = json.loads(f.read_text())
    summary["development"][f.stem[2:]] = {"kernelstudio_installed_wheel": d.get("kernelstudio_installed"),
                                          "idle_ms": d.get("idle_ms"), "busy_ms": d.get("busy_ms"),
                                          "failures": len(d.get("failures", []))}

# Two sets: the full suite on wheel d59334ae ("suite", prefix g-), and the
# final smoke on the final wheel f5bfb133 ("final", prefix k-).
for setname, folder, prefix in (("suite", "final2", "g-"), ("final", "final3", "k-")):
    for out in sorted((S / folder).glob(f"{prefix}*.out")):
        name = out.stem[len(prefix):]      # e.g. 7.4.0-resp-1, 7.3.0-jupyter, dark
        copy_text(out, OUT / "browser" / setname / "console" / f"{name}.txt")
        if "-resp-" in name:
            rows = [r for r in json_lines(out) if "busy_ms" in r]
            if rows:
                (lat / setname).mkdir(parents=True, exist_ok=True)
                (lat / setname / f"{name}.json").write_text(clean(json.dumps(rows[-1], indent=1)) + "\n")
                summary.setdefault(setname, {})[name] = {k: rows[-1].get(k) for k in ("ipykernel", "kernelstudio", "idle_ms", "busy_ms", "failures")}
        if name.endswith("-repro"):
            rows = [r for r in json_lines(out) if "mode" in r]
            (lat / "repro").mkdir(parents=True, exist_ok=True)
            (lat / "repro" / f"{name}.jsonl").write_text("".join(clean(json.dumps(r)) + "\n" for r in rows))
            summary["repro"][name] = {r["mode"]: {"idle_ms": r.get("idle_ms"), "busy_ms": r.get("busy_ms")} for r in rows}
    for d in sorted(S.glob(f"out-{prefix}*")):
        name = d.name[len(f"out-{prefix}"):]
        if "-resp-" in name or name.endswith("-repro"):
            continue
        if "-qs-" in name:
            copy_dir(d, OUT / "quickstart" / name.split("-qs-")[1])
        else:
            copy_dir(d, OUT / "browser" / setname / name)
summary["wheels"] = {"suite": "d59334ae15397ac62f06f8ef8f10177e9407a4ce0cc6d113680e3dec86eeff99",
                     "final": "f5bfb1334004c7713ac80f62e65de2b92b726fdc870986f0721ebfd54c5702d8"}
(lat / "summary.json").write_text(json.dumps(summary, indent=1) + "\n")

# Logs: JupyterLab of each final run, the build, and the restart diagnosis.
for f in sorted([*(S / "logs").glob("lab-g-*.log"), *(S / "logs").glob("lab-k-*.log")]):
    copy_text(f, OUT / "logs" / f.name)
for name, src in (("wheel-build.log", "wheel-build-rc2c.log"),
                  ("restart-subshell-trace.txt", "diag-reload4.txt"),
                  ("restart-fix-source-7.4.0.txt", "fix-restart-74.txt"),
                  ("interactive-fixtures-source-7.4.0.txt", "fix-int-74.txt")):
    if (S / "logs" / src).is_file():
        copy_text(S / "logs" / src, OUT / "logs" / name)
for f in sorted((S / "logs").glob("final-*.txt")):
    copy_text(f, OUT / "logs" / f.name)

# Harness scripts that are not in the repository.
for f in ("with_lab.sh", "lab.sh", "suite2.sh", "suite3.sh", "diag_reload.mjs", "preserve_rc2.py"):
    if (S / "tools" / f).is_file():
        copy_text(S / "tools" / f, OUT / "harness" / f)

# Dependency versions.
deps = OUT / "deps"
deps.mkdir(exist_ok=True)
for f in sorted(S.glob("deps-*.txt")):
    copy_text(f, deps / f.name[len("deps-"):])

# Artifacts and source manifest.
arts = {f"dist/{p.name}": sha(p) for p in sorted((REPO / "dist").glob("kernelstudio-0.1.0rc2*"))}
arts["dist/SHA256SUMS"] = sha(REPO / "dist/SHA256SUMS")
(OUT / "artifacts.sha256").write_text("".join(f"{h}  {n}\n" for n, h in arts.items()))
files = subprocess.run(["git", "ls-files", "-co", "--exclude-standard"], cwd=REPO, capture_output=True, text=True).stdout.split()
files = sorted(f for f in files if not f.startswith("docs/evidence/") and (REPO / f).is_file())
manifest = "".join(f"{sha(REPO / f)}  {f}\n" for f in files)
(OUT / "source.sha256").write_text(manifest)
print("source manifest", hashlib.sha256(manifest.encode()).hexdigest(), len(files), "files")

# Leaks check, then evidence checksums last.
leaks = []
for p in sorted(OUT.rglob("*")):
    if p.is_file() and p.suffix not in (".png", ".webm", ".jpg"):
        t = p.read_text(errors="replace")
        for bad in (HOME, USER, HOST, TMP):
            if bad and bad in t:
                leaks.append(f"{p.relative_to(OUT)}: {bad}")
        if EMAIL.search(t):
            leaks.append(f"{p.relative_to(OUT)}: an email address")
if leaks:
    sys.exit("not sanitized:\n" + "\n".join(leaks))
sums = [f"{sha(p)}  {p.relative_to(OUT)}\n" for p in sorted(OUT.rglob("*")) if p.is_file() and p.name != "evidence.sha256"]
(OUT / "evidence.sha256").write_text("".join(sums))
print("files", len(sums))
