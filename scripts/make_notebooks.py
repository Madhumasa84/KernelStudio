"""Generate notebooks/*.ipynb (shared install, agent and checklist cells live here).

    python scripts/make_notebooks.py notebooks      # needs nbformat

Edit this file, not the notebooks, then regenerate. The notebooks are saved
without outputs: outputs only come from real sessions.
"""
import hashlib
import sys
from pathlib import Path

import nbformat as nbf

OUT = Path(sys.argv[1])
md = nbf.v4.new_markdown_cell
code = nbf.v4.new_code_cell


def save(name, cells, title):
    nb = nbf.v4.new_notebook()
    nb.cells = cells
    for i, cell in enumerate(cells):  # stable ids: regenerating changes only what changed
        cell.id = hashlib.sha256(f"{name}:{i}".encode()).hexdigest()[:8]
    nb.metadata = {
        "kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"},
        "language_info": {"name": "python"},
        "title": title,
    }
    nbf.validate(nb)
    (OUT / name).write_text(nbf.writes(nb) + "")
    print("wrote", OUT / name)


# ----------------------------------------------------------------------------
# Shared pieces

# Pin the audited artifact, including when several revisions share a version.
WHEEL_SHA256 = "f5bfb1334004c7713ac80f62e65de2b92b726fdc870986f0721ebfd54c5702d8"
WHEEL_NAME = "kernelstudio-0.1.0rc2-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl"
INSTALL_CELL = '''# Attach the audited wheel as a private Kaggle input, upload to /content on
# Colab, or set KERNELSTUDIO_WHEEL before starting a local Jupyter server.
import hashlib, os, sys, subprocess
from pathlib import Path
if "kernelstudio" in sys.modules:
    raise RuntimeError("Restart the kernel before changing or verifying the installed wheel.")
if os.getenv("KERNELSTUDIO_WHEEL"):
    candidates = [Path(os.environ["KERNELSTUDIO_WHEEL"])]
elif "google.colab" in sys.modules and Path("/content").is_dir():
    candidates = list(Path("/content").glob("kernelstudio-*.whl"))
elif Path("/kaggle/input").is_dir():
    candidates = list(Path("/kaggle/input").rglob("kernelstudio-*.whl"))
else:
    candidates = list(Path("/content" if Path("/content").is_dir() else ".").glob("kernelstudio-*.whl"))
expected = "DIGEST"
matches = [p for p in candidates if p.is_file() and p.stat().st_size < 6_000_000
           and hashlib.sha256(p.read_bytes()).hexdigest() == expected]
if not matches:
    raise FileNotFoundError("Attach the audited x86_64 wheel with SHA-256 " + expected)
target = str(matches[0].resolve())
subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--only-binary=:all:", target])
# pip can otherwise retain a different build with the same version.
subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--no-deps", "--force-reinstall", target])
print("Installed", matches[0].name, expected)'''.replace("DIGEST", WHEEL_SHA256)
INSTALL = dict.fromkeys(("kaggle", "colab", "jupyter"), INSTALL_CELL)

PROBE_JS = '''

    export function render({model, el}) {
      const times = [];
      let t;
      const ping = () => {
        t = performance.now();
        model.send({ping:true}, undefined, [new Uint8Array([0,42,255]).buffer]);
      };
      function reply(msg, buffers) {
        const b = buffers[0];
        const bytes = b && new Uint8Array(b.buffer || b, b.byteOffset || 0, b.byteLength);
        if (!msg.pong || String(bytes) !== "0,42,255") {
          el.textContent = "Binary reply mismatch";
          return;
        }
        times.push(performance.now()-t);
        el.textContent = times.length + "/100 round trips";
        if (times.length < 100) ping();
        else { model.set("samples", times); model.save_changes(); }
      }
      model.on("msg:custom", reply);
      ping();
      return () => model.off("msg:custom", reply);
    }
'''

PROBE = '''import anywidget, traitlets
from IPython.display import display

class Probe(anywidget.AnyWidget):
    samples = traitlets.List().tag(sync=True)
    _esm = """''' + PROBE_JS + '''"""
probe = Probe()'''

KAGGLE_PROBE = '''from kernelstudio._kaggle_widget import KaggleWidget
from IPython.display import display
probe = KaggleWidget({}, 80, module="""''' + PROBE_JS.replace(
    'model.set("samples", times); model.save_changes();', 'model.send({samples:times});'
) + '''""")
probe.samples = []'''

ECHO = '''
def echo(widget, msg, buffers):
    if msg.get("ping") and len(buffers) == 1 and bytes(buffers[0]) == bytes([0,42,255]):
        studio.request("session.ping", timeout=10)
        widget.send({"pong": True}, buffers=[bytes(buffers[0])])
'''
PROBE += ECHO + "probe.on_msg(echo)\ndisplay(probe)"
KAGGLE_PROBE += ECHO + '''    samples = msg.get("samples")
    if isinstance(samples, list) and len(samples) == 100 and all(
        type(t) in (int, float) and 0 <= t < 120000 for t in samples
    ):
        widget.samples = samples
probe.on_msg(echo)
display(probe.box)'''

AGENT_INSTALL = '''# Optional: install coding agents. Running this cell is your confirmation.
# Each installer runs visibly in a terminal in the IDE, using the vendor's
# official command (shown in the terminal). Leave the list empty to skip.
AGENTS_TO_INSTALL = []          # e.g. ["claude", "codex"]

import time
for agent in AGENTS_TO_INSTALL:
    studio.request("agents.install", agent=agent, confirm=True)
deadline = time.time() + 600
while AGENTS_TO_INSTALL and time.time() < deadline:
    found = {a["id"]: a for a in studio.request("agents.list", refresh=True)["agents"]}
    if all(found.get(a, {}).get("installed") for a in AGENTS_TO_INSTALL):
        break
    time.sleep(10)
for a in studio.request("agents.list")["agents"]:
    print(f'{a["name"]:<12} {a.get("version") or "not installed"}')'''

MANUAL = '''# What automation cannot see: fill in True / False (and a note when False)
# from what you observed in the IDE above, then run the cell.
manual = {
    "ide_rendered_in_output_cell": None,
    "status_bar_shows_connected": None,
    "terminal_typing_works_and_does_not_trigger_notebook_shortcuts": None,
    "full_screen_program_renders (run htop or vim in a terminal)": None,
    "file_opens_edits_and_saves_with_ctrl_s": None,
    "agent_first_screen_visible (if an agent was launched)": None,
    "resources_panel_shows_cpu_and_memory": None,
    "expanded_mode_works (Ctrl+Shift+F11, Esc)": None,
    "reload_page_then_studio.show()_reconnects_with_scrollback": None,
    "busy_cell_and_queued_input": None,
    "binary_probe_100_samples": len(probe.samples) == 100,
    "multiple_simultaneous_requests": None,
}
notes = ""                      # anything unexpected, with screenshots attached to the issue
report["manual"] = {"observations": manual, "notes": notes}
path = feasibility.save(report, REPORT_PATH)
print("Saved", path)'''


def feasibility_notebook(provider, intro, launch, report_path, extra_after_launch=(), extra_end=()):
    cells = [
        md(intro),
        code(INSTALL[provider]),
        md("## 1. Launch\n\nThe IDE appears below. Wait until the status bar at the bottom shows **Connected**."),
        code(launch + "\nAGENTS_TO_INSTALL = []  # safe default when skipping the optional cell"),
        md("Wait for Connected. Run the next cell separately and wait for 100/100 before continuing. This measures a separate widget connection through a Python handler and Rust ping. Record a timeout if it stalls."),
        code(KAGGLE_PROBE if provider == "kaggle" else PROBE),
        *extra_after_launch,
        md("## 2. Leave AGENTS_TO_INSTALL empty\n\nSkip the next cell. Synchronized widget state can contain terminal text. Never enter credentials or sign in using this experimental adapter." if provider == "kaggle" else "## 2. Optional: coding agents\n\nSkip this if you only want the core checks. Agents need internet access and sign in with your own account in their terminal. Keep authentication in the official CLI and never save login screens."),
        code(AGENT_INSTALL),
        md("## 3. Automated checks\n\nRun this **after** the IDE shows Connected. Wait for the view to finish loading. Set network=False below if Internet access is restricted. The network check only tests TCP connectivity to pypi.org on port 443.\n\nOnly agents explicitly listed in AGENTS_TO_INSTALL are launched for a few seconds and stopped again. They show their first screen in the IDE and are never sent a prompt."),
        code(f'''from kernelstudio import feasibility

installed = AGENTS_TO_INSTALL if studio.capabilities["features"]["agents"]["enabled"] else []
report = feasibility.run(studio, agents=installed, network=True)
report["wheel_sha256"] = expected
report["binary_probe_ms"] = sorted(probe.samples)
# Kaggle's transport: where each frame's time went (browser queue, widget link, Python).
report["transport_steps"] = dict(probe=getattr(probe, "timing", dict)(), ide=studio.frontend_status().get("transport"))
print("Binary samples", len(probe.samples))
REPORT_PATH = "{report_path}"
feasibility.save(report, REPORT_PATH)
print(feasibility.summary(report))'''),
        md("## 4. Things to check by eye\n\nTry each item in the IDE, then record what you saw."),
        code(MANUAL),
        *extra_end,
        md("## 5. Close\n\nStops every terminal, agent and job, then the runtime, and checks that no process is left."),
        code('''print(feasibility.close(studio, report))
feasibility.save(report, REPORT_PATH)
print(feasibility.summary(report))'''),
        md("## 6. Save evidence privately\n\nDownload the JSON and review paths, notes, outputs, screenshots and console errors for sensitive data. Keep sign-in screens private. Restart the kernel, rerun from the top and record the result separately."),
    ]
    return cells


save("feasibility_kaggle.ipynb", feasibility_notebook(
    "kaggle",
    """# KernelStudio feasibility check: Kaggle

**Use synthetic private data. Do not sign in to agents or enter secrets. Widget state can contain transferred data.**

This notebook checks whether KernelStudio works on Kaggle, and records the
evidence. It covers installation, the IDE in the output cell, the transport
between the IDE and the kernel, terminals, files (including the read-only
`/kaggle/input`), Git, resources, coding agents, experiments, export and
cleanup.

**Settings (right sidebar):** Accelerator **None** (CPU is enough, and no
GPU quota is used), Internet **On** where allowed, and optionally attach a dataset so the
read-only check has something to look at. Run cells individually. Use only for permitted ML and data science work. Review https://www.kaggle.com/aup and competition rules first.
Nothing here keeps the session alive or works around Kaggle's limits.""",
    '''import kernelstudio
studio = kernelstudio.launch()''',
    "/kaggle/working/kernelstudio-feasibility-kaggle.json",
    extra_end=[
        md("### Persistence (optional)\n\nKaggle keeps `/kaggle/working` as notebook output when you **Save Version**. To check it, save a version (\"Save & Run All\" or a quick save), open the saved version's **Output** tab, and confirm that `kernelstudio-feasibility-kaggle.json` is there. Record it in the manual observations as `\"working_dir_kept_after_save_version\"`."),
    ],
), "KernelStudio feasibility: Kaggle")

save("feasibility_colab.ipynb", feasibility_notebook(
    "colab",
    """# KernelStudio feasibility check: Google Colab

This notebook checks whether KernelStudio works on Google Colab, and records
the evidence.

**Reduced mode by default.** Colab's FAQ restricts remote shells and similar
uses on free-of-charge runtimes. KernelStudio therefore turns the terminal
and coding agents off on Colab unless you confirm permission and a positive compute-unit
balance. On a free runtime the terminal and agent checks are expected to be
*skipped* with that reason. Everything else should pass.

Runtime type: CPU is enough. Run cells individually. Review https://research.google.com/colaboratory/faq.html first.""",
    '''import kernelstudio

# Set to True only with permission and a positive compute-unit balance. This
# enables the terminal and coding agents (Colab's usage policy).
PAID_RUNTIME = False

studio = kernelstudio.launch(colab_paid_runtime=PAID_RUNTIME)''',
    "/content/kernelstudio-feasibility-colab.json",
    extra_after_launch=[
        md("### Optional callback diagnostic\n\nRun separately after the widget probe. A successful callback alone cannot validate the IDE transport."),
        code('''from google.colab import output
from IPython.display import Javascript, JSON
output.register_callback("kernelstudio.audit_ping", lambda: JSON({"pong": bool(studio.request("session.ping"))}))
display(Javascript("""
google.colab.kernel.invokeFunction("kernelstudio.audit_ping", [], {}).then(
  reply => console.log("KernelStudio callback", reply.data["application/json"])
).catch(error => console.error("Callback failed", error.name));
"""))'''),
        md("### Optional: Google Drive\n\nColab deletes `/content` when the runtime is recycled. To keep work, mount Drive. This opens Colab's own consent dialog, and KernelStudio never mounts it by itself. Drive then appears as a workspace root after `studio.restart()`."),
        code('''# kernelstudio.colab_mount_drive()
# studio.restart()'''),
    ],
    extra_end=[
        md("Download the report from the Files panel (`/content/kernelstudio-feasibility-colab.json`) before the runtime is recycled."),
    ],
), "KernelStudio feasibility: Google Colab")

save("feasibility_jupyter.ipynb", feasibility_notebook(
    "jupyter",
    """# KernelStudio feasibility check: Jupyter

This notebook checks KernelStudio in JupyterLab, Jupyter Notebook 7 or
another Jupyter frontend, and records the evidence. Record the frontend and
its version in the notes at the end. The workspace is the directory the
kernel runs in.""",
    '''import kernelstudio
studio = kernelstudio.launch()''',
    "kernelstudio-feasibility-jupyter.json",
), "KernelStudio feasibility: Jupyter")

# ----------------------------------------------------------------------------
# Kaggle demo (12 steps)

demo = [
    md("""# KernelStudio on Kaggle: a 12-step tour

Use this notebook for permitted private ML work only. Do not sign in, enter credentials or transfer sensitive data through the synchronized controls. Review the Kaggle AUP and competition rules before enabling agents or Internet access. The tour includes a Linux terminal, an editor,
Git, coding agents, experiment tracking and resource monitoring, all inside
this notebook. **Everything here runs on CPU.** Set Accelerator to *None* so
no GPU quota is used, and Internet to *On* for installs.

The cells also run in a plain Jupyter environment: paths adapt to the
platform."""),
    md("## 1. Install KernelStudio"),
    code(INSTALL["kaggle"]),
    md("## 2. Launch the IDE\n\nThe IDE opens in the output cell. **Ctrl+Shift+F11** expands it to the whole window, and **Esc** returns."),
    code('''import kernelstudio
studio = kernelstudio.launch()

root = next(r for r in studio.provider.workspace_roots() if r.writable)
print(f"Workspace: {root.path}")'''),
    md("## 3. Create a Linux terminal\n\nClick **+** in the terminal panel, or press **Ctrl+Shift+`**. It is a real shell on this machine: try `nproc`, `free -h`, `htop`. A terminal can also be opened from Python:"),
    code('''term = studio.request("term.create", name="tour")
print("Opened terminal", term["id"], "running", " ".join(term["argv"]))'''),
    md("## 4. Claude Code detection only\n\nLeave both agent flags off. The experimental widget can retain sensitive terminal text."),
    code('''import time

def ensure_agent(agent_id, install=False):
    agents = {a["id"]: a for a in studio.request("agents.list", refresh=True)["agents"]}
    if not agents[agent_id].get("installed") and install:
        studio.request("agents.install", agent=agent_id, confirm=True)   # runs in a visible terminal
        for _ in range(60):
            time.sleep(10)
            agents = {a["id"]: a for a in studio.request("agents.list", refresh=True)["agents"]}
            if agents[agent_id].get("installed"):
                break
    return agents[agent_id]

LAUNCH_AGENTS = False   # opt in only for an authorized ML task
INSTALL_AGENTS = False   # set to True to install missing agents
claude = ensure_agent("claude", install=INSTALL_AGENTS)
if not LAUNCH_AGENTS:
    print("Skipping Claude Code launch")
elif claude.get("installed"):
    session = studio.request("agents.launch", agent="claude", cwd={"root": root.id, "path": ""})
    print("Claude Code", claude["version"], "is running in terminal", session["id"])
else:
    print("Claude Code is not installed. Install it from the agents panel or set INSTALL_AGENTS = True.")'''),
    md("## 5. Codex CLI detection only\n\nKeep both flags off and skip authentication."),
    code('''codex = ensure_agent("codex", install=INSTALL_AGENTS)
if not LAUNCH_AGENTS:
    print("Skipping Codex launch")
elif codex.get("installed"):
    session = studio.request("agents.launch", agent="codex", cwd={"root": root.id, "path": ""})
    print("Codex CLI", codex["version"], "is running in terminal", session["id"])
else:
    print("Codex CLI is not installed. Install it from the agents panel or set INSTALL_AGENTS = True.")'''),
    md("## 6. Create and edit files\n\nThis creates a small project. Open `tour/train.py` in the explorer, edit it, and save with **Ctrl+S**. If an agent changes a file you have open, the editor offers *Compare*, *Reload* or *Overwrite* instead of silently overwriting."),
    code('''TRAIN = """\\
# A tiny CPU-only experiment: logistic regression on synthetic data.
import math, random
from kernelstudio import Experiment

random.seed(0)
data = [(x, int(x + random.gauss(0, 0.5) > 0)) for x in (random.uniform(-3, 3) for _ in range(400))]
lr = 0.5
run = Experiment("tour-logreg", params={"lr": lr, "samples": len(data)})
w = b = 0.0
for epoch in range(40):
    gw = gb = loss = 0.0
    for x, y in data:
        p = 1 / (1 + math.exp(-(w * x + b)))
        loss -= y * math.log(p + 1e-9) + (1 - y) * math.log(1 - p + 1e-9)
        gw += (p - y) * x
        gb += p - y
    w -= lr * gw / len(data)
    b -= lr * gb / len(data)
    acc = sum((1 / (1 + math.exp(-(w * x + b))) > 0.5) == bool(y) for x, y in data) / len(data)
    run.log({"loss": loss / len(data), "accuracy": acc}, step=epoch)
run.finish()
print(f"done: w={w:.3f} b={b:.3f} accuracy={acc:.3f}")
"""
import os
if not os.path.isdir(os.path.join(root.path, "tour")):
    studio.request("fs.create", root=root.id, path="tour", dir=True)
studio.request("fs.write", root=root.id, path="tour/train.py", content=TRAIN)
studio.request("fs.write", root=root.id, path="tour/README.md", content="# Tour project\\n\\nCreated by the KernelStudio tour.\\n")
print([e["name"] for e in studio.request("fs.list", root=root.id, path="tour")["entries"]])'''),
    md("## 7. Work with Git\n\nThe **Source control** view shows changes, diffs, staging and commits. Remote operations (clone, pull, push) always ask first and run in a visible terminal, so your credential helper prompts there. KernelStudio never pushes on its own."),
    code('''repo = {"root": root.id, "path": "tour"}
studio.request("git.init", **repo)
studio.request("git.set_identity", **repo, name="Tour User", email="tour@example.com")   # this repository only
studio.request("git.stage", **repo, paths=["train.py", "README.md"])
studio.request("git.commit", **repo, message="Add tour project")
status = studio.request("git.status", **repo)
print("branch:", (status.get("branch") or {}).get("head"), "| uncommitted files:", len(status.get("files") or []))
print(studio.request("git.log", **repo, limit=1)["commits"][0]["subject"])'''),
    md("## 8. Run a small CPU experiment\n\nIn the editor, open `tour/train.py` and press **Run**: it runs in a new terminal. This cell does the same, then waits for it to finish. Watch the output in the IDE's terminal panel."),
    code('''import time
t = studio.request("term.create", kind="run", file={"root": root.id, "path": "tour/train.py"})
print("Running tour/train.py in terminal", t["id"], end="")
def running():
    return any(p["pid"] == t["pid"] and p["state"] == "running" for p in studio.request("proc.list")["processes"])
deadline = time.time() + 600
while running() and time.time() < deadline:
    print(".", end="", flush=True); time.sleep(1)
p = next(p for p in studio.request("proc.list")["processes"] if p["pid"] == t["pid"])
print(" finished with exit code", p["exit_code"])'''),
    md("## 9. Display experiment metrics\n\nOpen the **Experiments** view to see the curves, compare runs, and export CSV or JSON. The same data from Python:"),
    code('''runs = studio.request("exp.runs", experiment="tour-logreg")["runs"]
latest = runs[0]
series = studio.request("exp.metrics", run_ids=[latest["id"]])["series"]
for s in series:
    print(f'{s["key"]:<9} first={s["values"][0]:.3f} last={s["values"][-1]:.3f} ({s["points"]} points)')
try:
    import matplotlib.pyplot as plt
    fig, axes = plt.subplots(1, len(series), figsize=(4 * len(series), 3))
    for ax, s in zip(axes if len(series) > 1 else [axes], series):
        ax.plot(s["steps"], s["values"])
        ax.set_title(s["key"]); ax.set_xlabel("epoch")
    plt.tight_layout(); plt.show()
except ImportError:
    pass'''),
    md("## 10. Monitor resources\n\nThe **Resources** view shows CPU, memory, GPU and disk, with the container's real limits from cgroups, plus everything KernelStudio started. Sampling only happens while the view is open."),
    code('''import time
studio.request("res.snapshot"); time.sleep(1)          # CPU use is measured between two samples
snap = studio.request("res.snapshot")["sample"]
cpu, mem, gpu = snap["cpu"], snap["memory"], snap["gpu"]
print(f'CPU    {cpu.get("percent")}% of {cpu.get("allocation")} cores')
print(f'Memory {mem["used"] / 1e9:.1f} GB of {mem["limit"] / 1e9:.1f} GB')
print("GPU   ", ", ".join(d.get("name", "?") for d in gpu.get("devices", [])) if gpu.get("available") else gpu.get("reason"))
for p in studio.request("proc.list")["processes"]:
    if p["state"] == "running":
        print(f'  {p["label"]:<20} {p["cpu_percent"]:>5}% CPU {(p["rss_bytes"] or 0) / 1e6:>7.1f} MB')'''),
    md("## 11. Export the workspace\n\nNotebook disks are temporary. The export is built from a manifest: you see what is included before anything is written. Credentials, keys, `.env` files and agent sign-in data are never exported. It cannot detect every secret hardcoded in source files, so review the list. On Kaggle, files in `/kaggle/working` are kept as output when you **Save Version**. You can also push to GitHub (step 7) or upload to the Hugging Face Hub."),
    code('''archive = os.path.join(root.path, "tour-workspace.zip")
plan = studio.export(archive, source="tour", dry_run=True)      # prints what would be included, and why
print("Selected:", plan["selected"])
result = studio.export(archive, source="tour", overwrite=True)
# Later, in a new session:  studio.restore("tour-workspace.zip", dest="tour-restored")'''),
    md("## 12. Close the IDE cleanly\n\nThis stops terminals, agents and jobs, then the runtime. Files stay. Restarting the kernel does the same."),
    code('''code = studio.close()
print("KernelStudio closed, runtime exit code", code)'''),
]
save("kaggle_demo.ipynb", demo, "KernelStudio on Kaggle: a 12-step tour")

# ----------------------------------------------------------------------------
# GPU demo

gpu = [
    md("""# KernelStudio: optional GPU demo

**This notebook uses GPU quota.** Turn on a GPU accelerator only if you
mean to. KernelStudio itself never needs a GPU. Here it watches a GPU
workload: the Resources view shows utilization and memory while a PyTorch
job runs in a KernelStudio terminal, and the job logs its metrics to the
Experiments view."""),
    code(INSTALL["kaggle"]),
    code('''import kernelstudio, shutil, subprocess
studio = kernelstudio.launch()
root = next(r for r in studio.provider.workspace_roots() if r.writable)
gpu = studio.request("res.snapshot")["sample"]["gpu"]
print(gpu if gpu.get("available") else f'No GPU visible: {gpu.get("reason")}')'''),
    md("Open the **Resources** view now, then run the next cell. It writes a short benchmark and starts it in a terminal, so you can watch it live."),
    code('''BENCH = """\\
import time, torch
from kernelstudio import Experiment
assert torch.cuda.is_available(), "no CUDA device: turn on a GPU accelerator"
dev = torch.device("cuda")
run = Experiment("gpu-matmul", params={"device": torch.cuda.get_device_name(0)})
for step, n in enumerate([1024, 2048, 4096, 6144, 8192]):
    a = torch.randn(n, n, device=dev, dtype=torch.float16)
    b = torch.randn(n, n, device=dev, dtype=torch.float16)
    torch.cuda.synchronize(); t0 = time.perf_counter()
    for _ in range(20):
        c = a @ b
    torch.cuda.synchronize(); dt = (time.perf_counter() - t0) / 20
    tflops = 2 * n ** 3 / dt / 1e12
    run.log({"size": n, "tflops": tflops, "memory_gb": torch.cuda.max_memory_allocated() / 1e9}, step=step)
    print(f"{n:>5}: {tflops:6.1f} TFLOP/s")
    time.sleep(2)
run.finish()
"""
studio.request("fs.write", root=root.id, path="gpu_bench.py", content=BENCH)
t = studio.request("term.create", kind="run", file={"root": root.id, "path": "gpu_bench.py"})
print("Running in terminal", t["id"], "- watch the Resources and Experiments views.")'''),
    md("When it finishes, the **Experiments** view shows TFLOP/s and memory per matrix size. Turn the accelerator off afterwards to save quota."),
    code("studio.close()"),
]
save("gpu_demo.ipynb", gpu, "KernelStudio: optional GPU demo")

# ----------------------------------------------------------------------------
# MuJoCo demo

mujoco = [
    md("""# KernelStudio: optional MuJoCo robotics demo (CPU only)

Simulates a small two-link arm with [MuJoCo](https://mujoco.org) on the
CPU, renders it headlessly to a video, and shows the video and the
controller's metrics in KernelStudio. MuJoCo is **not** a KernelStudio
dependency. This notebook installs it for the demo only.

Rendering needs an off-screen OpenGL backend: EGL (with a GPU) or OSMesa
(CPU). If neither is available, the demo still simulates and draws the arm
with matplotlib instead."""),
    code(INSTALL["kaggle"] + "\n%pip install -q mujoco imageio"),
    code('''import os, subprocess, sys
# Pick a headless OpenGL backend that actually renders here, tested in a
# subprocess (a missing backend can break `import mujoco` itself).
PROBE = "import mujoco; mujoco.Renderer(mujoco.MjModel.from_xml_string('<mujoco/>'), 16, 16).render()"
def renders(backend):
    env = {**os.environ, "MUJOCO_GL": backend, "PYOPENGL_PLATFORM": backend}
    return subprocess.run([sys.executable, "-c", PROBE], env=env, capture_output=True, timeout=120).returncode == 0
BACKEND = next((b for b in ("egl", "osmesa") if renders(b)), None)
if BACKEND:
    os.environ["MUJOCO_GL"] = os.environ["PYOPENGL_PLATFORM"] = BACKEND
print("Off-screen rendering:", BACKEND or "not available (the video is drawn with matplotlib instead)")

import kernelstudio
studio = kernelstudio.launch()
root = next(r for r in studio.provider.workspace_roots() if r.writable)'''),
    md("A two-link arm (an original model written for this demo) reaches for a moving target with a PD controller. Each step logs the tracking error to the Experiments view."),
    code('''import math, numpy as np, mujoco
from kernelstudio import Experiment

ARM = """
<mujoco model="reacher-demo">
  <option timestep="0.005" gravity="0 0 0"/>
  <worldbody>
    <light pos="0 0 3"/>
    <geom type="plane" size="3 3 0.1" rgba="0.92 0.92 0.95 1"/>
    <body name="upper" pos="0 0 0.05">
      <joint name="shoulder" type="hinge" axis="0 0 1" damping="0.05"/>
      <geom type="capsule" fromto="0 0 0 0.3 0 0" size="0.03" rgba="0.2 0.45 0.8 1"/>
      <body name="lower" pos="0.3 0 0">
        <joint name="elbow" type="hinge" axis="0 0 1" damping="0.05"/>
        <geom type="capsule" fromto="0 0 0 0.25 0 0" size="0.025" rgba="0.95 0.55 0.15 1"/>
        <site name="tip" pos="0.25 0 0" size="0.02"/>
      </body>
    </body>
    <body name="target" mocap="true" pos="0.35 0.2 0.05">
      <geom type="sphere" size="0.03" rgba="0.1 0.7 0.3 0.8" contype="0" conaffinity="0"/>
    </body>
  </worldbody>
  <actuator>
    <motor joint="shoulder" gear="1" ctrlrange="-2 2"/>
    <motor joint="elbow" gear="1" ctrlrange="-2 2"/>
  </actuator>
</mujoco>
"""
model = mujoco.MjModel.from_xml_string(ARM)
data = mujoco.MjData(model)

def ik(x, y, l1=0.3, l2=0.25):
    d = np.clip((x * x + y * y - l1 * l1 - l2 * l2) / (2 * l1 * l2), -1, 1)
    q2 = math.acos(d)
    q1 = math.atan2(y, x) - math.atan2(l2 * math.sin(q2), l1 + l2 * math.cos(q2))
    return np.array([q1, q2])

run = Experiment("mujoco-reacher", params={"timestep": model.opt.timestep, "kp": 4.0, "kd": 0.4})
frames_qpos, targets = [], []
steps = 1200
for i in range(steps):
    t = i * model.opt.timestep
    target = np.array([0.35 + 0.12 * math.cos(1.5 * t), 0.18 * math.sin(1.5 * t)])
    data.mocap_pos[0][:2] = target
    q_ref = ik(*target)
    data.ctrl[:] = np.clip(4.0 * (q_ref - data.qpos) - 0.4 * data.qvel, -2, 2)
    mujoco.mj_step(model, data)
    if i % 10 == 0:
        err = float(np.linalg.norm(data.site_xpos[0][:2] - target))
        run.log({"tracking_error_m": err, "torque_abs": float(np.abs(data.ctrl).sum())}, step=i)
        frames_qpos.append(data.qpos.copy()); targets.append(target.copy())
print(f"simulated {steps} steps ({steps * model.opt.timestep:.1f} s); final tracking error {err * 100:.1f} cm")'''),
    md("Render the trajectory to a video in the workspace. Open `mujoco/reacher.mp4` (or `.gif`) in the explorer to play it in KernelStudio's viewer."),
    code('''import imageio.v2 as imageio
out_dir = os.path.join(root.path, "mujoco"); os.makedirs(out_dir, exist_ok=True)
frames = []
try:
    if not BACKEND:
        raise RuntimeError("no off-screen OpenGL backend")
    renderer = mujoco.Renderer(model, height=360, width=480)
    cam = mujoco.MjvCamera(); cam.lookat[:] = [0.25, 0, 0]; cam.distance = 1.1; cam.elevation = -60; cam.azimuth = 90
    for q, target in zip(frames_qpos, targets):
        data.qpos[:] = q; data.mocap_pos[0][:2] = target
        mujoco.mj_forward(model, data)
        renderer.update_scene(data, camera=cam)
        frames.append(renderer.render())
    how = "MuJoCo renderer (" + os.environ["MUJOCO_GL"] + ")"
except Exception as e:
    print(f"Rendering with MuJoCo is not possible here ({e}); drawing with matplotlib instead.")
    import matplotlib; matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    fig, ax = plt.subplots(figsize=(4.8, 3.6), dpi=100)
    for q, target in zip(frames_qpos, targets):
        ax.clear(); ax.set_xlim(-0.1, 0.65); ax.set_ylim(-0.35, 0.35); ax.set_aspect("equal"); ax.axis("off")
        p1 = 0.3 * np.array([math.cos(q[0]), math.sin(q[0])])
        p2 = p1 + 0.25 * np.array([math.cos(q[0] + q[1]), math.sin(q[0] + q[1])])
        ax.plot([0, p1[0]], [0, p1[1]], lw=6, color="#2f6fcc"); ax.plot([p1[0], p2[0]], [p1[1], p2[1]], lw=5, color="#f08c26")
        ax.scatter([target[0]], [target[1]], s=120, color="#1a9e4d", alpha=0.8)
        fig.canvas.draw(); frames.append(np.asarray(fig.canvas.buffer_rgba())[..., :3].copy())
    how = "matplotlib fallback"
try:
    path = os.path.join(out_dir, "reacher.mp4"); imageio.mimsave(path, frames, fps=20)
except Exception:
    path = os.path.join(out_dir, "reacher.gif"); imageio.mimsave(path, frames, duration=0.05)
run.log_artifact(path, meta={"type": "video", "frames": len(frames)})
run.finish()
print(f"{len(frames)} frames via {how} -> {path}")'''),
    md("The **Experiments** view shows the tracking error falling as the arm catches the target. Close the IDE when done."),
    code("studio.close()"),
]
save("mujoco_demo.ipynb", mujoco, "KernelStudio: optional MuJoCo demo")

# ----------------------------------------------------------------------------
# Quickstart validation (Kaggle and Colab): 16 numbered steps, one report.
#
# AUTOMATED cells check one thing each and record it in RESULTS without
# stopping the notebook. MANUAL cells need a person in the browser; their
# observations go in MANUAL, and the report refuses to call the IDE working
# interactively without them.

QS = {
    "kaggle": {
        "title": "KernelStudio quickstart validation: Kaggle",
        "report": "/kaggle/working/kernelstudio-quickstart-kaggle.json",
        "launch": "studio = kernelstudio.launch()",
        "intro": """# KernelStudio quickstart validation: Kaggle

This notebook checks, step by step, whether KernelStudio works in a Kaggle
notebook, then writes a sanitized report. It takes 20 to 40 minutes. **No GPU
is needed.**

**Before you start** (MANUAL_VALIDATION.md in the release explains each step)

1. In the right sidebar, under **Session options**, set **Accelerator: None**
   and **Internet: On**. Internet is needed for the wheel's one dependency
   (anywidget), the coding agents and MuJoCo.
2. Attach the release wheel. Click **Add Input**, then your private dataset
   that holds `__WHEEL_NAME__`. Alternatively, set `WHEEL_URL` in Step 3.
3. Run the cells **one at a time, from the top** (Shift+Enter). Do not use
   *Run All*, and do not use *Save & Run All* to validate. Several steps need
   you to look at the IDE, and widget messages only arrive between cells.

**Labels.**
* **AUTOMATED** cells check something themselves.
* **MANUAL** steps ask you to do something in the IDE and record what you
  saw (True or False).
* A run without the MANUAL observations does **not** show that the IDE works
  interactively, and the report says so. That includes Kaggle's *Save & Run
  All*, which runs without a browser.

**Policies.** Use this only for work permitted by Kaggle's terms
(https://www.kaggle.com/aup) and any competition rules. Nothing here keeps a
session alive or works around Kaggle's limits. Never put secrets in cells or
outputs. On Kaggle the IDE's data passes through two hidden ipywidgets
controls, so read Step 10 before signing in to an agent.""",
    },
    "colab": {
        "title": "KernelStudio quickstart validation: Google Colab",
        "report": "/content/kernelstudio-quickstart-colab.json",
        "launch": """# Set to True only if you have permission and a positive compute-unit balance
# (Colab's terms). It turns on the terminal and coding agents.
PAID_RUNTIME = False
studio = kernelstudio.launch(colab_paid_runtime=PAID_RUNTIME)""",
        "intro": """# KernelStudio quickstart validation: Google Colab

This notebook checks, step by step, whether KernelStudio works in Google
Colab, then writes a sanitized report. It takes 20 to 40 minutes. **Use a CPU
runtime**: *Runtime > Change runtime type > CPU*.

**Before you start** (MANUAL_VALIDATION.md in the release explains each step)

1. Upload the release wheel `__WHEEL_NAME__` to `/content`. Open the **Files**
   panel on the left and drag the file into it. Alternatively, set `WHEEL_URL`
   in Step 3.
2. Run the cells **one at a time, from the top** (Shift+Enter). Do not use
   *Run all*. Several steps need you to look at the IDE, and widget messages
   only arrive between cells.

**Release validation uses reduced mode.** Keep `PAID_RUNTIME = False`; Colab's
FAQ (https://research.google.com/colaboratory/faq.html) restricts remote
shells on free runtimes. Steps 8, 10 and 11 are skipped, and Steps 12 to 14
run their programs in the notebook kernel. Paid-mode terminal checks are
separate and do not qualify this release gate.

**Labels.**
* **AUTOMATED** cells check something themselves.
* **MANUAL** steps ask you to do something in the IDE and record what you
  saw (True or False).
* A run without the MANUAL observations does **not** show that the IDE works
  interactively, and the report says so.

**Persistence.** Colab deletes `/content` when the runtime is recycled.
Download the report at the end.""",
    },
}

QS_HELPERS = r'''# Step 0 [AUTOMATED]: helpers used by every step. Run this first.
import json, os, platform, re, shutil, subprocess, sys, time, uuid
from pathlib import Path

RESULTS = {}   # step -> what the automated check found
MANUAL = {}    # step -> what you saw in the browser (you fill these in)
QS_DIR = "ks_quickstart"

def record(step, name, fn):
    """Run one automated check. A failure is recorded and printed, not raised,
    so the remaining steps still run."""
    t0 = time.perf_counter()
    try:
        out = fn()
        status, detail = ("skipped", out[1]) if isinstance(out, tuple) and out[:1] == ("skip",) else ("passed", out)
    except Exception as e:
        status, detail = "failed", f"{type(e).__name__}: {e}"
    RESULTS[str(step)] = {"name": name, "status": status, "seconds": round(time.perf_counter() - t0, 2), "detail": detail}
    print(f"Step {step} ({name}): {status.upper()}")
    if detail:
        print("  ", json.dumps(detail, default=str, indent=1)[:3000])
    return detail if status == "passed" else None

def wait_for(pred, timeout, every=0.5):
    end = time.time() + timeout
    while True:
        value = pred()
        if value or time.time() > end:
            return value
        time.sleep(every)

def versions(*names):
    from importlib.metadata import version, PackageNotFoundError
    found = {}
    for n in names:
        try:
            found[n] = version(n)
        except PackageNotFoundError:
            found[n] = None
    return found
print("Helpers ready.")'''

QS_ENV = r'''# Step 1 [AUTOMATED]: which platform is this?
import socket

def environment():
    if "google.colab" in sys.modules:
        where = "colab"
    elif os.getenv("KAGGLE_KERNEL_RUN_TYPE") or Path("/kaggle/input").is_dir():
        where = "kaggle"
    else:
        where = "jupyter"
    try:
        socket.create_connection(("pypi.org", 443), timeout=5).close()
        internet = True
    except OSError:
        internet = False
    gpu = None
    if shutil.which("nvidia-smi"):
        r = subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True, timeout=30)
        gpu = r.stdout.strip() or None
    info = {
        "platform": where,
        "expected": "__PLATFORM__",
        "kaggle_run_type": os.getenv("KAGGLE_KERNEL_RUN_TYPE"),
        "headless_batch_run": os.getenv("KAGGLE_KERNEL_RUN_TYPE") == "Batch",
        "internet": internet,
        "gpu_attached": gpu,
    }
    if where != "__PLATFORM__":
        print(f"Note: this notebook is meant for __PLATFORM__, but this looks like {where}. The checks still run.")
    if info["headless_batch_run"]:
        print("This is a headless run (Save & Run All). Browser steps cannot be validated in it.")
    if gpu:
        print("A GPU is attached but not needed. Switch the accelerator off to save quota.")
    if not internet:
        print("No internet access: installing dependencies, agents and MuJoCo will fail.")
    return info

ENV = record(1, "Runtime environment", environment) or {}'''

QS_SYSTEM = r'''# Step 2 [AUTOMATED]: Python and Linux versions.
def system():
    libc, libc_version = platform.libc_ver()
    os_release = {}
    if Path("/etc/os-release").is_file():
        for line in Path("/etc/os-release").read_text().splitlines():
            key, _, value = line.partition("=")
            os_release[key] = value.strip('"')
    meminfo = Path("/proc/meminfo").read_text() if Path("/proc/meminfo").is_file() else ""
    mem = re.search(r"MemTotal:\s+(\d+)", meminfo)
    info = {
        "python": platform.python_version(),
        "machine": platform.machine(),
        "libc": f"{libc} {libc_version}",
        "os": os_release.get("PRETTY_NAME"),
        "linux_kernel": platform.release(),
        "cpus": os.cpu_count(),
        "memory_gb": round(int(mem.group(1)) / 1e6, 1) if mem else None,
        "optional_extras": "supported" if sys.version_info >= (3, 11) else "need Python 3.11+ (dependency advisories)",
    }
    problems = []
    if sys.version_info < (3, 9):
        problems.append("KernelStudio needs Python 3.9 or newer")
    if platform.machine() != "x86_64":
        problems.append("the release wheel is built for x86_64 Linux")
    if libc != "glibc" or tuple(int(x) for x in libc_version.split(".")[:2]) < (2, 17):
        problems.append("the wheel needs glibc 2.17 or newer")
    if problems:
        raise RuntimeError("; ".join(problems) + f": {info}")
    return info

record(2, "Python and Linux", system)'''

QS_INSTALL = r'''# Step 3 [AUTOMATED]: install the release wheel, checked by SHA-256.
# The wheel is found in the attached inputs, or set WHEEL_URL to an https://
# address of that exact file. Any file whose checksum differs is refused.
import hashlib, tempfile, urllib.request

EXPECTED_SHA256 = "__DIGEST__"
WHEEL_NAME = "__WHEEL_NAME__"
WHEEL_URL = ""

if "kernelstudio" in sys.modules:
    raise RuntimeError("KernelStudio is already imported. Restart the kernel and run again from Step 0.")

def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()

candidates = [Path(os.environ["KERNELSTUDIO_WHEEL"])] if os.getenv("KERNELSTUDIO_WHEEL") else []
for folder, pattern in (("/kaggle/input", "**/kernelstudio-*.whl"), ("/content", "kernelstudio-*.whl"), (".", "kernelstudio-*.whl")):
    if Path(folder).is_dir():
        candidates += sorted(Path(folder).glob(pattern))
if WHEEL_URL:
    if not WHEEL_URL.startswith("https://"):
        raise ValueError("WHEEL_URL must start with https://")
    download = Path(tempfile.mkdtemp()) / WHEEL_NAME
    urllib.request.urlretrieve(WHEEL_URL, download)
    candidates.append(download)
checked = {str(p): sha256(p) for p in candidates if p.is_file() and p.stat().st_size < 16_000_000}
match = next((p for p, digest in checked.items() if digest == EXPECTED_SHA256), None)
if match is None:
    raise FileNotFoundError(f"No wheel with SHA-256 {EXPECTED_SHA256}. Files found and their checksums: {checked or 'none'}")
# pip needs the original file name; inputs and downloads may rename it.
target = Path(tempfile.mkdtemp()) / WHEEL_NAME
shutil.copyfile(match, target)
subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--only-binary=:all:", str(target)])
# The same version number could belong to another build: replace it.
subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--no-deps", "--force-reinstall", str(target)])
record(3, "Install the release wheel", lambda: {"wheel": WHEEL_NAME, "sha256": EXPECTED_SHA256, "source": "WHEEL_URL" if WHEEL_URL and match == str(download) else "attached file"})'''

QS_RUNTIME = r'''# Step 4 [AUTOMATED]: the Rust runtime in the wheel starts, answers and stops.
import kernelstudio
from importlib.metadata import distribution
from kernelstudio import _runtime
from kernelstudio._studio import Studio

def runtime():
    binary = Path(_runtime.find_binary()).resolve()
    dist = distribution("kernelstudio")
    shipped = [Path(dist.locate_file(f)).resolve() for f in dist.files or [] if f.name == "kernelstudio-runtime"]
    assert binary in shipped, f"{binary} is not the runtime installed with the wheel ({shipped})"
    assert binary.read_bytes()[:4] == b"\x7fELF", "not a Linux executable"
    version = subprocess.run([str(binary), "--version"], capture_output=True, text=True, timeout=30)
    assert version.returncode == 0, version.stderr
    session = Studio(headless=True).start()   # a separate session, closed again below
    try:
        times = []
        for _ in range(50):
            t0 = time.perf_counter()
            session.request("session.ping", timeout=10)
            times.append((time.perf_counter() - t0) * 1000)
        times.sort()
        welcome = session.runtime.welcome or {}
    finally:
        code = session.close()
    return {"kernelstudio": kernelstudio.__version__, "runtime": version.stdout.strip(),
            "protocol": welcome.get("protocol"), "ping_ms_p50": round(times[25], 2),
            "ping_ms_max": round(times[-1], 2), "exit_code": code}

record(4, "Rust runtime", runtime)'''

QS_TRANSPORT = r'''# Step 5 [AUTOMATED]: which widget transport will carry the IDE?
from kernelstudio._studio import detect_provider

def transport():
    provider = detect_provider(None)
    v = versions("ipykernel", "ipywidgets", "anywidget", "jupyterlab_widgets", "comm", "traitlets",
                 "jupyter_server", "jupyterlab", "notebook")
    kind = {"kaggle": "ipywidgets controls with a JavaScript output (KernelStudio's Kaggle adapter)",
            "colab": "anywidget through Colab's custom widget manager"}.get(provider.name, "anywidget")
    ipk = tuple(int(x) for x in re.findall(r"\d+", v["ipykernel"] or "0")[:2])
    return {"provider": provider.name, "transport": kind, "versions": v,
            "kernel_subshells": ipk >= (7, 0), "provider_transports": provider.transports()}

TRANSPORT = record(5, "Widget transport", transport) or {}'''

QS_PROBE_MD = """## Step 6 [AUTOMATED, page open]: messages in both directions

The next cell shows a small probe. It sends 100 messages with binary
attachments from the browser to Python and back. Run it, **wait until it
shows 100/100 round trips**, then run the cell after it. No clicking is
needed, but the page must be open. If the count stops moving for a minute,
run the check cell anyway: it records the failure."""

QS_PROBE_CHECK = r'''# Step 6b [AUTOMATED]: run after the probe shows 100/100.
def round_trips():
    s = sorted(probe.samples)
    if len(s) < 100:
        raise AssertionError(f"only {len(s)}/100 round trips arrived")
    out = {"round_trips": len(s), "p50_ms": round(s[49], 1), "p95_ms": round(s[94], 1), "max_ms": round(s[-1], 1)}
    if hasattr(probe, "timing"):
        # Kaggle's transport: where each round trip's time went. queue_ms is the
        # wait in the browser, link_ms the notebook's widget link in both
        # directions, kernel_ms the part spent in Python.
        out["steps"] = probe.timing()
    return out

record(6, "Messages in both directions", round_trips)'''

QS_LAUNCH_MD = """## Step 7 [MANUAL + AUTOMATED]: launch the IDE

Run the next cell. The IDE appears in its output. Wait until the status bar
at the bottom of the IDE shows **Connected**. Then run the check cell and
record what you saw."""

QS_LAUNCH = r'''# Step 7 [MANUAL]: launch the IDE in this notebook.
LAUNCH
root = next(r for r in studio.provider.workspace_roots() if r.writable)
FEATURES = {k: f.enabled for k, f in studio.provider.features().items()}
print("Workspace:", root.path)
print("Turned off here:", {k: f.reason for k, f in studio.provider.features().items() if not f.enabled} or "nothing")'''

QS_LAUNCH_CHECK = r'''# Step 7b [AUTOMATED]: run after the IDE shows Connected.
def connected():
    st = studio.frontend_status()
    if not (st["connected"] and st.get("from_frontend") and st.get("confirmed")):
        raise AssertionError(f"the IDE has not confirmed its connection: {st}. Wait for Connected, then run this cell again.")
    return {k: st.get(k) for k in ("connected", "confirmed", "hello", "from_frontend", "batches_to_frontend")}

record(7, "IDE connected", connected)

# MANUAL: replace each None with True or False, then run this cell again.
MANUAL["7"] = {
    "ide_visible_in_the_output_cell": None,
    "status_bar_shows_connected": None,
}'''

QS_TERMINAL = r'''# Step 8 [AUTOMATED]: a real shell runs a command in an IDE terminal.
def terminal():
    if not FEATURES.get("terminal"):
        return ("skip", studio.provider.features()["terminal"].reason)
    folder = Path(root.path) / QS_DIR
    folder.mkdir(exist_ok=True)
    out = folder / "terminal.txt"
    if out.exists():
        out.unlink()
    t0 = time.perf_counter()
    t = studio.request("term.create", name="quickstart", cwd={"root": root.id, "path": QS_DIR})
    command = "printf 'KS-%s\\n' $((6*7)) > terminal.txt; tty >> terminal.txt; echo $TERM >> terminal.txt\r"
    studio.runtime.send_raw({"t": "note", "m": "term.input", "p": {"id": t["id"], "data": command}})
    ok = wait_for(lambda: out.is_file() and len(out.read_text().splitlines()) >= 3, 20)
    lines = out.read_text().splitlines() if out.is_file() else []
    assert ok and lines[0] == "KS-42", f"the shell did not run the command within 20 s ({lines})"
    return {"terminal": t["id"], "first_command_ms": round((time.perf_counter() - t0) * 1000),
            "pty": lines[1], "TERM": lines[2]}

record(8, "Terminal runs commands", terminal)'''

QS_TERMINAL_MD = """### Step 8, MANUAL: use the terminal yourself

Skip this on Colab's free runtime, where terminals are off. Otherwise, in
the IDE:

1. The **quickstart** terminal shows the command that Step 8 typed. Click
   **+** in the terminal panel to open a new terminal, then click inside
   the terminal so that the next steps type into it.
2. Type `echo hello` and press Enter. The output should appear at once.
3. Type quickly: `python3 -c "print(sum(range(10**7)))"`. Every character
   should appear as you type, without pauses.
4. Run `top` (press `q` to quit) and `vi` (type `:q` and Enter). Both
   full-screen programs should draw correctly.
5. In the terminal, type `a`, `b` and `dd`. These must reach the shell and
   must **not** add or delete notebook cells.
6. **Busy cell.** Run the next cell, which keeps the kernel busy for 30
   seconds. While it runs, type `echo busy` in the terminal and press Enter.
   Note when the output appeared: at once, only after the cell finished, or
   never.
7. **Command line.** Under the terminal is a command line (on Kaggle it is
   shown from the start; elsewhere turn it on with the command-line button
   below the list of terminals). Type `echo line` there and press Enter.
   The text must appear as you type, and the command must run in the
   terminal.

After the busy cell has finished, run the two cells below it: the first
records what you saw, the second what the IDE's link to the kernel carried
while you typed."""

QS_TERMINAL_MD_REDUCED = """### Step 8, MANUAL: skipped in reduced mode

The release gate keeps Colab in reduced mode, where terminals are disabled.
Terminal observations are recorded as n/a. Paid-mode terminal checks are
separate and do not qualify this release."""

QS_BUSY = r'''# Step 8, MANUAL: keeps the kernel busy for 30 s. Type in the IDE terminal meanwhile.
time.sleep(30)
print("Busy cell finished.")'''

QS_TYPING_CHECK = r'''# Step 8b [AUTOMATED]: run after the manual terminal checks.
def typing_transport():
    # What the IDE's link to the kernel carried so far. On Kaggle, "transport"
    # says where each frame's time went (p50, p95 and max in milliseconds):
    # queue_ms waiting in the browser, link_ms in the notebook's widget link,
    # kernel_ms in Python. "woken_pulls" above zero means that Kaggle delivers
    # the kernel's own widget updates, so output does not wait for a poll.
    st = studio.frontend_status()
    return {k: st[k] for k in ("from_frontend", "batches_to_frontend", "to_frontend", "pulls", "woken_pulls", "transport") if k in st}

record("8b", "Transport while typing", typing_transport)'''

QS_TERMINAL_MANUAL = r'''# Step 8, MANUAL: record what you saw (True/False, or "n/a" if terminals are off here).
MANUAL["8"] = {
    "new_terminal_opens_with_a_prompt": None,
    "typing_echoes_at_once": None,
    "fast_typing_without_pauses": None,
    "full_screen_programs_render": None,
    "terminal_keys_do_not_trigger_notebook_shortcuts": None,
    "busy_cell_input": None,   # "at once", "after the cell finished" or "never"
    "command_line_sends_a_line_on_enter": None,
}'''

QS_TERMINAL_MANUAL_REDUCED = r'''# Step 8, MANUAL: record what you saw (True/False, or "n/a" if terminals are off here).
MANUAL["8"] = {
    "new_terminal_opens_with_a_prompt": "n/a",
    "typing_echoes_at_once": "n/a",
    "fast_typing_without_pauses": "n/a",
    "full_screen_programs_render": "n/a",
    "terminal_keys_do_not_trigger_notebook_shortcuts": "n/a",
    "busy_cell_input": "n/a",
    "command_line_sends_a_line_on_enter": "n/a",
}'''

QS_FILES = r'''# Step 9 [AUTOMATED]: the file service creates, lists, renames and protects files.
def files():
    base = f"{QS_DIR}/files"
    for d in (QS_DIR, base):
        if not (Path(root.path) / d).is_dir():
            studio.request("fs.create", root=root.id, path=d, dir=True)
    w = studio.request("fs.write", root=root.id, path=f"{base}/edit_me.py", content='print("hello from KernelStudio")\n')
    assert (Path(root.path) / base / "edit_me.py").read_text().startswith("print("), "content on disk differs"
    r = studio.request("fs.read", root=root.id, path=f"{base}/edit_me.py")
    assert r["revision"] == w["revision"], (r["revision"], w["revision"])
    studio.request("fs.write", root=root.id, path=f"{base}/scratch.txt", content="x")
    studio.request("fs.move", root=root.id, path=f"{base}/scratch.txt", to_path=f"{base}/renamed.txt", overwrite=True, confirm=True)
    names = [e["name"] for e in studio.request("fs.list", root=root.id, path=base)["entries"]]
    assert {"edit_me.py", "renamed.txt"} <= set(names), names
    refused = {}
    for label, call in (
        ("stale_revision", lambda: studio.request("fs.write", root=root.id, path=f"{base}/edit_me.py", content="x", expected_revision="0-0-0.0")),
        ("outside_workspace", lambda: studio.request("fs.list", root=root.id, path="../../../../../../etc")),
    ):
        try:
            call()
            refused[label] = "NOT REFUSED"
        except Exception as e:
            refused[label] = getattr(e, "code", type(e).__name__)
    assert refused == {"stale_revision": "conflict", "outside_workspace": "outside_workspace"}, refused
    read_only = next((r for r in studio.provider.workspace_roots() if not r.writable), None)
    if read_only is not None:
        try:
            studio.request("fs.write", root=read_only.id, path="ks-probe.txt", content="x")
            refused["read_only_root"] = "NOT REFUSED"
        except Exception as e:
            refused["read_only_root"] = getattr(e, "code", type(e).__name__)
        assert refused["read_only_root"] == "read_only", refused
    return {"files": names, "refused": refused}

record(9, "File service", files)'''

QS_FILES_MD = """### Step 9, MANUAL: explorer and editor

1. In the IDE's **Explorer**, open `ks_quickstart/files/edit_me.py`.
2. Add a new last line: `# edited in KernelStudio`
3. Press **Ctrl+S**. The tab's unsaved-changes marker should disappear.
4. Run the next cell, which checks the file on disk."""

QS_FILES_CHECK = r'''# Step 9b [AUTOMATED]: your edit from the editor reached the disk.
def editor_saved():
    text = (Path(root.path) / QS_DIR / "files" / "edit_me.py").read_text()
    assert "# edited in KernelStudio" in text, "the edit is not on disk yet: save with Ctrl+S and run this cell again"
    return {"saved_from_editor": True}

record("9b", "Editor saves to disk", editor_saved)
MANUAL["9"] = {
    "explorer_shows_the_quickstart_folder": None,
    "file_opens_in_the_editor": None,
    "ctrl_s_saves_without_a_notebook_shortcut_firing": None,
}'''

QS_PROJECT = r'''# The small multi-file project used by Steps 10 to 13 (files are written with
# the IDE's file service, so they appear in the Explorer).
PROJECT = {
    "calc/__init__.py": '"""A tiny package used by the KernelStudio quickstart."""\nfrom .ops import add, scale\nfrom .text import word_count\n\n__all__ = ["add", "scale", "word_count"]\n',
    "calc/ops.py": "def add(a, b):\n    return a + b\n\n\ndef scale(xs, k):\n    return [x * k for x in xs]\n",
    "calc/text.py": "import re\n\n\ndef word_count(text):\n    return len(re.findall(r\"[A-Za-z0-9']+\", text))\n",
    "main.py": 'from calc import add, scale, word_count\n\nNUMBERS = [3, 1, 4, 1, 5, 9, 2, 6]\n\nif __name__ == "__main__":\n    print("sum:", sum(NUMBERS))\n    print("add:", add(2, 3))\n    print("scaled:", scale(NUMBERS[:3], 10))\n    print("words:", word_count("KernelStudio runs Python projects"))\n',
    "tests/__init__.py": "",
    "tests/test_ops.py": "import unittest\n\nfrom calc import add, scale\n\n\nclass OpsTest(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(2, 3), 5)\n\n    def test_scale(self):\n        self.assertEqual(scale([1, 2], 3), [3, 6])\n\n\nif __name__ == \"__main__\":\n    unittest.main()\n",
    "tests/test_text.py": "import unittest\n\nfrom calc import word_count\n\n\nclass TextTest(unittest.TestCase):\n    def test_words(self):\n        self.assertEqual(word_count(\"one two, three\"), 3)\n\n    def test_empty(self):\n        self.assertEqual(word_count(\"\"), 0)\n\n\nif __name__ == \"__main__\":\n    unittest.main()\n",
    "run_checks.py": 'import json, subprocess, sys, unittest\n\nsuite = unittest.defaultTestLoader.discover("tests", top_level_dir=".")\nresult = unittest.TextTestRunner(verbosity=2).run(suite)\nmain = subprocess.run([sys.executable, "main.py"], capture_output=True, text=True)\nprint(main.stdout)\nreport = {"tests_run": result.testsRun, "failures": len(result.failures), "errors": len(result.errors),\n          "main_exit": main.returncode, "main_output": main.stdout.splitlines()}\nopen("checks.json", "w").write(json.dumps(report))\nsys.exit(0 if result.wasSuccessful() and main.returncode == 0 else 1)\n',
}

def write_project(folder):
    """Create the project in `folder` (relative to the workspace) through the IDE's file service."""
    parts = Path(folder).parts
    for i in range(1, len(parts) + 1):
        d = "/".join(parts[:i])
        if not (Path(root.path) / d).is_dir():
            studio.request("fs.create", root=root.id, path=d, dir=True)
    for sub in sorted({str(Path(p).parent) for p in PROJECT if "/" in p}):
        if not (Path(root.path) / folder / sub).is_dir():
            studio.request("fs.create", root=root.id, path=f"{folder}/{sub}", dir=True)
    for rel, text in PROJECT.items():
        studio.request("fs.write", root=root.id, path=f"{folder}/{rel}", content=text)
    return Path(root.path) / folder

def run_file(rel, timeout=900):
    """Run a Python file in a visible IDE terminal, or in the kernel where the
    platform turns terminals off. Returns (exit code, where it ran)."""
    if FEATURES.get("terminal"):
        t = studio.request("term.create", kind="run", file={"root": root.id, "path": rel})
        def finished():
            p = next((p for p in studio.request("proc.list")["processes"] if p["pid"] == t["pid"]), None)
            return p if p and p["state"] != "running" else None
        p = wait_for(finished, timeout, 1)
        if not p:
            raise TimeoutError(f"{rel} was still running after {timeout} s")
        return p["exit_code"], f"IDE terminal {t['id']}"
    path = Path(root.path) / rel
    env = {**os.environ, "KERNELSTUDIO_DATA_DIR": str(studio.provider.data_dir())}
    r = subprocess.run([sys.executable, "-u", path.name], cwd=path.parent, env=env, timeout=timeout)
    return r.returncode, "notebook kernel (terminals are off on this platform)"

AGENT_PROMPT = """In this folder is a small Python package `calc`, with unittest tests in `tests/`.
1. Create `calc/stats.py` with functions `mean(xs)`, `median(xs)` and `stdev(xs)` (population standard deviation). Each raises ValueError for an empty list.
2. Create `tests/test_stats.py` with unittest tests for all three functions, including the empty-list case.
3. Change `main.py` so that it also prints the mean and median of NUMBERS.
4. Run `python -m unittest discover -s tests -v`, then `python main.py`, and fix anything that fails.
Show me the final test output."""
print("Project helpers ready.")'''

QS_AGENTS_MD = {
    "kaggle": """## Steps 10 and 11: Coding agent checks

Third-party agent sign-in and authenticated tasks are excluded from this
hosted validation notebook. Leave `AGENTS_PERMITTED = False`; the report
records these steps as skipped. Kaggle's synchronized widget values may be
retained and are not confidential. Do not load platform secrets into agents,
enter credentials or use sensitive data.""",
    "colab": """## Steps 10 and 11: Coding agent checks

Third-party agent sign-in and authenticated tasks are excluded from this
hosted validation notebook. Leave `AGENTS_PERMITTED = False`; the report
records these steps as skipped. The release gate validates Colab's reduced
mode only; it does not establish terminal or agent support. Do not load
platform secrets into agents or enter credentials during this validation.""",
}

QS_AGENT_SETTINGS = r'''# Keep third-party agent sign-in disabled in hosted release validation.
AGENTS_PERMITTED = False'''

QS_AGENT = r'''# Step NUM [AUTOMATED]: install (if needed) and start AGENT_NAME.
INSTALL_AGENTS = True   # False: only start an agent that is already installed

def start_agent(agent_id):
    if ENV.get("platform") in ("kaggle", "colab"):
        return ("skip", "Third-party agent tasks are excluded from hosted release validation")
    if not AGENTS_PERMITTED:
        return ("skip", "AGENTS_PERMITTED is False: running third-party coding agents here was not confirmed as allowed")
    if not FEATURES.get("agents"):
        return ("skip", studio.provider.features()["agents"].reason)
    def lookup():
        return {a["id"]: a for a in studio.request("agents.list", refresh=True, timeout=120)["agents"]}[agent_id]
    info = lookup()
    if not info.get("installed"):
        if not INSTALL_AGENTS:
            return ("skip", "not installed, and INSTALL_AGENTS is False")
        print("Installing with:", (info.get("install") or {}).get("display"), "(see the IDE terminal)")
        studio.request("agents.install", agent=agent_id, confirm=True)
        info = wait_for(lambda: (lambda a: a if a.get("installed") else None)(lookup()), 900, 10)
        if not info:
            raise TimeoutError("not installed after 15 minutes; read the install terminal in the IDE")
    folder = f"{QS_DIR}/agent-{agent_id}"
    write_project(folder)
    t = studio.request("agents.launch", agent=agent_id, cwd={"root": root.id, "path": folder}, cols=120, rows=36)
    time.sleep(8)   # long enough to fail at startup if it is going to
    running = any(p.get("pid") == t["pid"] and p.get("state") == "running" for p in studio.request("proc.list")["processes"])
    assert running, "the agent exited within 8 seconds; read its terminal in the IDE"
    return {"version": info.get("version"), "terminal": t["id"], "folder": folder,
            "installed_with": (info.get("install") or {}).get("display")}

record(NUM, "AGENT_NAME starts", lambda: start_agent("AGENT_ID"))'''

QS_AGENT_TASK_MD = """### Step NUM, MANUAL: skipped

Third-party agent testing is excluded from hosted release validation. Do not
start or sign in to AGENT_NAME in this notebook."""

QS_AGENT_TASK = r'''# Step NUM is deliberately skipped for hosted release validation.
print("Skipped: authenticated agent testing is outside this release gate.")'''

QS_AGENT_CHECK = r'''# Step NUMb [AUTOMATED]: check AGENT_NAME's work on the project.
def agent_work(agent_id):
    d = Path(root.path) / QS_DIR / f"agent-{agent_id}"
    if not (d / "calc" / "stats.py").is_file():
        return ("skip", "calc/stats.py does not exist: the agent task was not done (yet)")
    assert (d / "tests" / "test_stats.py").is_file(), "tests/test_stats.py was not created"
    assert (d / "main.py").read_text() != PROJECT["main.py"], "main.py was not changed"
    tests = subprocess.run([sys.executable, "-m", "unittest", "discover", "-s", "tests", "-v"], cwd=d, capture_output=True, text=True, timeout=300)
    ran = re.search(r"Ran (\d+) test", tests.stderr)
    assert tests.returncode == 0, tests.stderr[-1500:]
    main = subprocess.run([sys.executable, "main.py"], cwd=d, capture_output=True, text=True, timeout=60)
    assert main.returncode == 0, main.stderr[-1500:]
    check = ("import calc.stats as s\n"
             "assert s.mean([1, 2, 3, 4]) == 2.5 and s.median([3, 1, 2]) == 2\n"
             "assert abs(s.stdev([2, 4, 4, 4, 5, 5, 7, 9]) - 2.0) < 1e-9\n"
             "try:\n    s.mean([])\nexcept ValueError:\n    pass\nelse:\n    raise SystemExit('mean([]) did not raise ValueError')\n")
    behaviour = subprocess.run([sys.executable, "-c", check], cwd=d, capture_output=True, text=True, timeout=60)
    assert behaviour.returncode == 0, behaviour.stderr[-1500:]
    return {"tests_run": int(ran.group(1)) if ran else None, "main_output": main.stdout.splitlines()[-4:]}

record("NUMb", "AGENT_NAME completed the project task", lambda: agent_work("AGENT_ID"))
MANUAL["NUM"] = {
    "agent_first_screen_visible": "n/a",
    "signed_in_with_the_official_flow": "n/a",
    "agent_asked_before_changing_files_or_running_commands": "n/a",
    "agent_ran_python_and_the_tests_itself": "n/a",
}'''

QS_RUN_PROJECT = r'''# Step 12 [AUTOMATED]: a multi-file Python project runs, with its tests.
def project():
    folder = f"{QS_DIR}/project"
    d = write_project(folder)
    checks = d / "checks.json"
    if checks.exists():
        checks.unlink()
    code, where = run_file(f"{folder}/run_checks.py", timeout=300)
    result = json.loads(checks.read_text()) if checks.is_file() else None
    assert code == 0 and result, f"exit code {code}, result {result}"
    assert result["tests_run"] == 4 and result["main_output"][0] == "sum: 31", result
    return {"ran_in": where, **result}

record(12, "Multi-file project and tests", project)'''

QS_TRAIN = r'''# Step 13 [AUTOMATED]: a small CPU training run, tracked as an experiment.
TRAIN = """# Logistic regression on synthetic data: CPU only, about a second.
import math, random
from kernelstudio import Experiment

random.seed(0)
data = [(x, int(x + random.gauss(0, 0.5) > 0)) for x in (random.uniform(-3, 3) for _ in range(400))]
run = Experiment("quickstart-logreg", params={"lr": 0.5, "samples": len(data)})
w = b = 0.0
for epoch in range(40):
    gw = gb = loss = 0.0
    for x, y in data:
        p = 1 / (1 + math.exp(-(w * x + b)))
        loss -= y * math.log(p + 1e-9) + (1 - y) * math.log(1 - p + 1e-9)
        gw += (p - y) * x
        gb += p - y
    w -= 0.5 * gw / len(data)
    b -= 0.5 * gb / len(data)
    acc = sum((1 / (1 + math.exp(-(w * x + b))) > 0.5) == bool(y) for x, y in data) / len(data)
    run.log({"loss": loss / len(data), "accuracy": acc}, step=epoch)
run.finish()
print(f"accuracy={acc:.3f}")
"""

def train():
    rel = f"{QS_DIR}/project/train.py"
    studio.request("fs.write", root=root.id, path=rel, content=TRAIN)
    code, where = run_file(rel, timeout=600)
    assert code == 0, f"train.py exited with {code}"
    latest = studio.request("exp.runs", experiment="quickstart-logreg")["runs"][0]
    series = {s["key"]: s for s in studio.request("exp.metrics", run_ids=[latest["id"]])["series"]}
    accuracy = series["accuracy"]["values"][-1]
    assert series["loss"]["points"] == 40 and accuracy > 0.8, (series["loss"]["points"], accuracy)
    return {"ran_in": where, "run": latest["id"][:8], "final_accuracy": round(accuracy, 3),
            "final_loss": round(series["loss"]["values"][-1], 4)}

record(13, "CPU training run", train)
# MANUAL: open the Experiments view in the IDE and look at quickstart-logreg.
MANUAL["13"] = {"experiments_view_shows_loss_and_accuracy_curves": None, "chart_axis_numbers_are_readable": None}'''

QS_MUJOCO = r'''# Step 14 [AUTOMATED]: a MuJoCo physics simulation on the CPU.
# This installs the `mujoco` package into this notebook's Python. Set to
# False to skip.
RUN_MUJOCO = True

SIM = """# A two-link arm follows a moving target with a PD controller (CPU, no rendering).
import json, math, time
import numpy as np, mujoco
from kernelstudio import Experiment

ARM = (
    '<mujoco model="quickstart-arm"><option timestep="0.005" gravity="0 0 0"/><worldbody>'
    '<body name="upper" pos="0 0 0.05"><joint name="shoulder" type="hinge" axis="0 0 1" damping="0.05"/>'
    '<geom type="capsule" fromto="0 0 0 0.3 0 0" size="0.03"/>'
    '<body name="lower" pos="0.3 0 0"><joint name="elbow" type="hinge" axis="0 0 1" damping="0.05"/>'
    '<geom type="capsule" fromto="0 0 0 0.25 0 0" size="0.025"/><site name="tip" pos="0.25 0 0" size="0.02"/>'
    '</body></body>'
    '<body name="target" mocap="true" pos="0.35 0.2 0.05"><geom type="sphere" size="0.03" contype="0" conaffinity="0"/></body>'
    '</worldbody><actuator><motor joint="shoulder" gear="1" ctrlrange="-2 2"/>'
    '<motor joint="elbow" gear="1" ctrlrange="-2 2"/></actuator></mujoco>'
)
model = mujoco.MjModel.from_xml_string(ARM)
data = mujoco.MjData(model)

def ik(x, y, l1=0.3, l2=0.25):
    d = np.clip((x * x + y * y - l1 * l1 - l2 * l2) / (2 * l1 * l2), -1, 1)
    q2 = math.acos(d)
    return np.array([math.atan2(y, x) - math.atan2(l2 * math.sin(q2), l1 + l2 * math.cos(q2)), q2])

run = Experiment("quickstart-mujoco", params={"timestep": model.opt.timestep, "kp": 4.0, "kd": 0.4})
steps, t0 = 4000, time.perf_counter()
for i in range(steps):
    t = i * model.opt.timestep
    target = np.array([0.35 + 0.12 * math.cos(1.5 * t), 0.18 * math.sin(1.5 * t)])
    data.mocap_pos[0][:2] = target
    data.ctrl[:] = np.clip(4.0 * (ik(*target) - data.qpos) - 0.4 * data.qvel, -2, 2)
    mujoco.mj_step(model, data)
    if i % 20 == 0:
        err = float(np.linalg.norm(data.site_xpos[0][:2] - target))
        run.log({"tracking_error_m": err}, step=i)
run.finish()
result = {"mujoco": mujoco.__version__, "steps": steps, "simulated_s": steps * model.opt.timestep,
          "wall_s": round(time.perf_counter() - t0, 2), "final_error_m": round(err, 4)}
open("mujoco_result.json", "w").write(json.dumps(result))
print(result)
"""

def simulate():
    if not RUN_MUJOCO:
        return ("skip", "RUN_MUJOCO is False")
    subprocess.check_call([sys.executable, "-m", "pip", "install", "-q", "--only-binary=:all:", "mujoco"])
    rel = f"{QS_DIR}/project/mujoco_sim.py"
    studio.request("fs.write", root=root.id, path=rel, content=SIM)
    out = Path(root.path) / QS_DIR / "project" / "mujoco_result.json"
    if out.exists():
        out.unlink()
    code, where = run_file(rel, timeout=900)
    assert code == 0 and out.is_file(), f"mujoco_sim.py exited with {code}"
    result = json.loads(out.read_text())
    assert result["final_error_m"] < 0.05, result
    return {"ran_in": where, **result}

record(14, "MuJoCo CPU simulation", simulate)'''

QS_EXPORT = r'''# Step 15 [AUTOMATED]: export the project to a zip, restore it elsewhere, compare.
import zipfile

def export_restore():
    src = f"{QS_DIR}/project"
    marker = "KS-FAKE-SECRET-" + uuid.uuid4().hex
    (Path(root.path) / src / ".env").write_text(f"API_TOKEN={marker}\n")
    archive = f"{QS_DIR}/project-export.zip"
    made = studio.export(archive, source=src, overwrite=True, quiet=True)
    with zipfile.ZipFile(Path(root.path) / archive) as z:
        names = z.namelist()
        assert not any(marker.encode() in z.read(n) for n in names), "the .env secret was exported"
    dest = f"{QS_DIR}/project-restored"
    back = studio.restore(archive, dest=dest, overwrite=True, quiet=True)
    assert not back["errors"], back["errors"]
    original, restored = Path(root.path) / src, Path(root.path) / dest
    compared = 0
    for f in restored.rglob("*"):
        if f.is_file():
            assert f.read_bytes() == (original / f.relative_to(restored)).read_bytes(), f"{f.name} differs"
            compared += 1
    for rel in PROJECT:
        assert (restored / rel).is_file(), f"{rel} is missing after restore"
    assert not (restored / ".env").exists(), ".env was restored"
    return {"archive_bytes": made["size"], "files_exported": made["files"], "files_compared": compared,
            "env_file_excluded": True}

record(15, "Export and restore", export_restore)'''

QS_REPORT = r'''# Step 16 [AUTOMATED]: a sanitized diagnostic report.
import getpass
from kernelstudio import feasibility

def sanitize(text):
    """Remove the home folder, host and user names, and anything that looks
    like a credential, from the report text."""
    home = os.path.expanduser("~")
    if home not in ("", "/"):
        text = text.replace(home, "~")
    for word, label in ((socket.gethostname(), "<host>"), (getpass.getuser(), "<user>")):
        if word and len(word) >= 4 and word not in ("root", "jovyan", "kaggle"):
            text = re.sub(rf"\b{re.escape(word)}\b", label, text)
    for name, value in os.environ.items():
        if re.search(r"KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|AUTH", name, re.I) and len(value) >= 8:
            text = text.replace(value, f"<{name}>")
    patterns = (r"sk-[A-Za-z0-9_\-]{16,}", r"gh[pousr]_[A-Za-z0-9]{20,}", r"hf_[A-Za-z0-9]{20,}",
                r"xox[abpr]-[A-Za-z0-9\-]{10,}", r"AIza[0-9A-Za-z_\-]{30,}",
                r"eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}")
    for p in patterns:
        text = re.sub(p, "<redacted>", text)
    return text

def verdict():
    failed = sorted(k for k, r in RESULTS.items() if r["status"] == "failed")
    open_items = sorted(f"{step}.{k}" for step, obs in MANUAL.items() for k, v in obs.items() if v is None)
    negative = sorted(f"{step}.{k}" for step, obs in MANUAL.items() for k, v in obs.items() if v is False)
    expected = {"7", "8", "9", "10", "11", "13"}
    open_items += sorted(f"{step} (cell not run)" for step in expected - set(MANUAL))
    if ENV.get("headless_batch_run"):
        gui = "not established: headless run without a browser"
    elif open_items:
        gui = "not established: browser observations are missing"
    elif negative or failed:
        gui = "problems found"
    else:
        gui = "observed working in this session"
    return {"automated_failed": failed, "manual_not_recorded": open_items, "manual_false": negative,
            "interactive_gui": gui}

FULL = feasibility.run(studio, agents=[], network=True)
REPORT = {
    "kind": "kernelstudio-quickstart",
    "notebook": "__PLATFORM___quickstart",
    "date": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    "kernelstudio": kernelstudio.__version__,
    "wheel_sha256": EXPECTED_SHA256,
    "environment": ENV,
    "transport": TRANSPORT,
    "steps": RESULTS,
    "manual": MANUAL,
    "verdict": verdict(),
    "feasibility": FULL,
    "diagnostics": studio.diagnostics(network=True),
}
REPORT_PATH = Path("__REPORT__")
if not REPORT_PATH.parent.is_dir():   # not on __PLATFORM__, e.g. a local dry run
    REPORT_PATH = Path(REPORT_PATH.name).resolve()

def save_report():
    REPORT["verdict"] = verdict()
    REPORT_PATH.write_text(sanitize(json.dumps(REPORT, indent=1, default=str)) + "\n")
    return REPORT_PATH

record(16, "Diagnostic report", lambda: {"saved": str(save_report()), "feasibility": FULL["summary"]})
print(json.dumps(REPORT["verdict"], indent=1))
print({k: r["status"] for k, r in RESULTS.items()})'''

QS_CLOSE = r'''# Close: stop terminals, agents and the runtime, and check that nothing is left.
REPORT["close"] = feasibility.close(studio, FULL)
print("Report:", save_report())
print(REPORT["close"]["status"], REPORT["close"]["detail"])'''

QS_END_MD = {
    "kaggle": """## Save the report

The report is `/kaggle/working/kernelstudio-quickstart-kaggle.json`. Download
it from the **Output** section of the right sidebar, or keep it with *Save
Version*. Read it before you share it. It is sanitized, but it lists
package versions, folder names and your notes.

To validate again from scratch, use *Run > Restart & clear cell outputs*,
then start from Step 0.""",
    "colab": """## Save the report

The report is `/content/kernelstudio-quickstart-colab.json`. Download it from
the **Files** panel before the runtime is recycled. Read it before you share
it. It is sanitized, but it lists package versions, folder names and your
notes.

To validate again from scratch, use *Runtime > Restart session*, then start
from Step 0.""",
}


def quickstart(provider):
    q = QS[provider]

    def sub(text):
        return (text.replace("__PLATFORM__", provider).replace("__DIGEST__", WHEEL_SHA256)
                .replace("__WHEEL_NAME__", WHEEL_NAME).replace("__REPORT__", q["report"]))

    probe = (KAGGLE_PROBE if provider == "kaggle" else PROBE)
    # Step 4 checks the runtime: the probe only measures the widget path.
    ping = '        studio.request("session.ping", timeout=10)\n'
    assert ping in probe
    head = "# Step 6 [AUTOMATED, page open]: widget round trips with binary attachments.\n"
    if provider == "colab":
        head += ("try:\n    from google.colab import output\n"
                 "    output.enable_custom_widget_manager()  # needed for anywidget on Colab\n"
                 "except ImportError:\n    pass  # not on Colab, e.g. a local dry run\n")
    probe = head + probe.replace(ping, "")

    def agent(num, agent_id, name):
        r = lambda s: s.replace("NUM", str(num)).replace("AGENT_NAME", name).replace("AGENT_ID", agent_id)
        return [code(r(QS_AGENT)), md(r(QS_AGENT_TASK_MD)), code(r(QS_AGENT_TASK)), code(r(QS_AGENT_CHECK))]

    cells = [
        md(sub(q["intro"])),
        code(QS_HELPERS),
        md("## Steps 1 and 2: environment"),
        code(sub(QS_ENV)),
        code(QS_SYSTEM),
        md("## Step 3: install the wheel\n\nThe cell looks for the wheel in the attached inputs and checks its SHA-256. If the kernel already imported KernelStudio, restart it first."),
        code(sub(QS_INSTALL)),
        md("## Steps 4 and 5: runtime and transport"),
        code(QS_RUNTIME),
        code(QS_TRANSPORT),
        md(QS_PROBE_MD),
        code(probe),
        code(QS_PROBE_CHECK),
        md(QS_LAUNCH_MD),
        code(QS_LAUNCH.replace("LAUNCH", "import kernelstudio\n" + q["launch"])),
        code(QS_LAUNCH_CHECK),
        md("## Step 8: terminal"),
        code(QS_TERMINAL),
        md(QS_TERMINAL_MD_REDUCED if provider == "colab" else QS_TERMINAL_MD),
        code(QS_BUSY),
        code(QS_TERMINAL_MANUAL_REDUCED if provider == "colab" else QS_TERMINAL_MANUAL),
        code(QS_TYPING_CHECK),
        md("## Step 9: files and editor"),
        code(QS_FILES),
        md(QS_FILES_MD),
        code(QS_FILES_CHECK),
        md("## The test project\n\nThis cell defines the small multi-file project, and the task given to the agents in Steps 10 and 11."),
        code(QS_PROJECT),
        md(QS_AGENTS_MD[provider]),
        code(QS_AGENT_SETTINGS),
        *agent(10, "claude", "Claude Code"),
        *agent(11, "codex", "Codex"),
        md("## Steps 12 to 14: run code\n\nWhere terminals are on, each program runs in a new IDE terminal so you can watch it. Otherwise it runs in this kernel."),
        code(QS_RUN_PROJECT),
        code(QS_TRAIN),
        code(QS_MUJOCO),
        md("## Step 15: export and restore\n\nExports the project to a zip with a manifest, restores it into another folder and compares every file. A fake secret in `.env` must not be exported."),
        code(QS_EXPORT),
        md("## Step 16: report\n\nRuns the standard feasibility checks once more, then writes one sanitized JSON report with every step's result, your observations and the verdict."),
        code(sub(QS_REPORT)),
        code(QS_CLOSE),
        md(QS_END_MD[provider]),
    ]
    save(f"{provider}_quickstart.ipynb", cells, q["title"])


quickstart("kaggle")
quickstart("colab")
