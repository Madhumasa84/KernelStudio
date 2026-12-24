# KernelStudio RC1 live validation

The December 14 rc2 Windows Chrome runs are recorded in the [rc2 hosted CPU validation log](evidence/rc2-windows-chrome/README.md).

**Release held, 2026-12-13.** The rebuilt Linux wheel supports local CPU development in the tested JupyterLab. Both hosted CPU trials used the account owner's signed-in **Windows Chrome**. On [Kaggle](KAGGLE_VALIDATION.md) the Python and Rust backend reproduced the ML workflow, and a later stock widget adapter rendered the IDE. Rapid typing delayed terminal display. Keep credentials out of synchronized controls. On [Colab](COLAB_VALIDATION.md) the first trial exposed two transport defects and an installer bug. A fresh CPU trial with the corrected wheel verified the reduced workspace, file save, CPU display, 100 binary replies and a restored ML project. Both temporary compute sessions were released. The private notebooks and Kaggle input remain in the account.

## Results and evidence

[Machine-readable summary](evidence/rc1-audit/summary.json) · [Compatibility matrix](COMPATIBILITY.md) · [Bugs and fixes](BUG_FIXES.md) · [Security review](SECURITY_AUDIT.md) · [Measurements](BENCHMARKS.md) · [Stress and recovery](STRESS_TEST_REPORT.md)

| Suite | Independent baseline | After corrections | Evidence |
|---|---|---|---|
| Rust workspace | 76 passed on isolated rerun | 77 passed, unchanged native runtime | [Original](evidence/rc1-audit/original-rust.log), [final](evidence/rc1-audit/rust.log) |
| TypeScript and Vitest | 12 passed | 14 passed | [Original](evidence/rc1-audit/initial-checks.log), [final](evidence/colab-cpu-2026-12-13/colab-js.log) |
| Python against installed wheel | 25 passed and 1 skipped on 3.12 without pyarrow, 26 passed on 3.10 with pyarrow | [39 passed](evidence/kaggle-adapter/python.xml) with pyarrow on 3.10 | [3.12](evidence/rc1-audit/clean312.log), [3.10](evidence/rc1-audit/original-pytest.xml), [final](evidence/colab-cpu-2026-12-13/cloud-py.xml) |
| Standard browser checks | 27 passed, 1 failed | 28 passed | [Original](evidence/rc1-audit/original-browser.json), [final](evidence/colab-cpu-2026-12-13/jupyter-browser.json) |
| Extended browser checks | No corresponding supplied suite | 12 groups passed | [Interactive results and probe samples](evidence/colab-cpu-2026-12-13/jupyter-interactive.json) |
| Compiler-free installs | 4 passed | 4 passed | [Original](evidence/rc1-audit/images.log), [final](evidence/kaggle-adapter/compiler-free.log) |
| Kaggle control attachment | Failed in first hosted adapter | 1 local regression passed | [Lifecycle test](evidence/kaggle-adapter/mount.tap) |
| Notebook lookup regression | Failed when both mounts existed | 1 passed | [Test](../e2e/test_notebook_installer.py), [results](evidence/colab-cpu-2026-12-13/lookup.log) |
| Kaggle CPU | 13 passed, 1 failed on c4ad9163 | 14 passed on 7bdd84e3 | [Report](evidence/kaggle-adapter/report.json) |
| Colab CPU | Misleading transport pass on c4ad9163 | 13 passed, 1 skipped | [Report](evidence/colab-cpu-2026-12-13/report.json) |

**203 automated checks executed, 203 passed, 0 failed.** This comprises 176 local checks and groups plus 27 executed hosted checks across the indicated revisions. One additional Colab terminal check was skipped by design. Both GPU suites are blocked. There are 50 blocked hosted feature cells, including the 44 GPU cells. Those are coverage gaps, not executed cases. The [matrix](COMPATIBILITY.md) records feature-level blocks separately. Counts exclude baseline retries, the pre-fix Colab run, exploratory probes, nested assertions and dependency scans. Rapid Kaggle input stalled visible echo outside the automated checks. The optional dependency gate failed and a kernel restart initiated outside JupyterLab timed out. Both are independent release findings.

The initial 30 MB browser flood stalled for 1,833 ms, over the unchanged 1,000 ms limit. Early Rust runs hit timeouts on different requests and inherited a global signing requirement. The original source reconstruction used the sdist plus seven missing template sources checked against the initial manifest. The isolated Rust run passed. One c4ad9163 key-echo observation reached the three-second polling limit despite a passing median. Machine load differed between trials. No causal speedup is inferred. The [regression log](evidence/rc1-audit/regressions.log) retains failures.

## Identity and build

There was no HEAD. The SHA-256 of the sorted [pre-test file manifest](evidence/rc1-audit/source.sha256) was `1b802a132d1fdf9aa108807da7647435f3fd78706f6b9a0a7c6d079550a2b54a`. It covers nonignored repository files. The ignored release artifacts were hashed separately before installation.

| Wheel | SHA-256 |
|---|---|
| [Supplied](evidence/rc1-audit/original.sha256) | `6b8a7cb6b1545f885af44291d9accd411c045a0deba9a60b164e03a3d416f696` |
| [Audited rebuild](evidence/rc1-audit/final.sha256) | `c4ad9163f395937355da52bfb0013d4ae365ff04027ee4ac9e2de2cf39eb1a38` |
| [Hosted correction](evidence/colab-cpu-2026-12-13/SHA256SUMS) | `fb6bdd9f6331940d0ffcf9e8f8ae35fe54c400922dba91e02001c6d044e8d9ae` |
| [Kaggle adapter](evidence/kaggle-adapter/SHA256SUMS) | `7bdd84e32103881138bc8f44fe789b82b78b5c1026d2c4ed256f3d38088f1183` |

All retain the version 0.1.0rc1. Use the digest for selection. The [first rebuild](evidence/rc1-audit/intermediate.sha256) covered Hub integration. The [next build](evidence/rc1-audit/prepack.sha256) included disk and media corrections. After bytecode removal [ccbc4774](evidence/rc1-audit/before-network.sha256) was used for direct performance and stress. [9aae29b4](evidence/rc1-audit/prepaste-final.sha256) corrected feasibility reporting and was used for the ML and synthetic marker reruns. Build c4ad9163 changed the JS bundle and busy-cell guidance. Runtime, ML and archive code were unchanged from those reruns.

The build used Cargo, Vite and maturin on manylinux2014 x86_64. The c4ad9163 assembly used wheel 0.48.0 unpack and pack to reuse the tested native executable, update Python and static content, remove local caches and regenerate RECORD. It was installed and exercised as a wheel. A fresh maturin sdist includes the required template files. The extracted corrected sdist [passed its Rust suite](evidence/rc1-audit/sdist-rust.log) before the last reserve-message regression was added. The final sdist was content-checked. [Build checks](evidence/rc1-audit/build.log) include artifact integrity. [All 29 wheel payload records](evidence/rc1-audit/packaging.json) matched the packaged hashes and the Python and static assets matched the sdist. The local dist directory contains SHA256SUMS and a 169-component CycloneDX SBOM for the core distribution.

Cargo build, fmt, Clippy, tests, tsc, Vitest, frontend bundling and local workflow lint completed. CI now checks template inputs and rejects development bytecode. The GitHub workflows themselves have no recorded remote run. No ARM64 build environment or hardware was available. No tag, publication, repository setup or account configuration was performed.

The earlier wheel fb6bdd9f repacks the same executable with the corrected relay, provider notices, feasibility check and frontend. [Package comparison](evidence/colab-cpu-2026-12-13/packaging.json) verifies 29 payload hashes, Python and static file equality with the regenerated sdist and 169 SBOM components. [Updated notebook validation](evidence/colab-cpu-2026-12-13/notebooks.json) checks the new digest and negative cases. The [current build](evidence/kaggle-adapter/SHA256SUMS) adds the experimental Kaggle adapter. It passed installed Python tests and Kaggle CPU checks. Local browser and Colab evidence remains on fb6bdd9f. See [notebook checks](evidence/kaggle-adapter/notebook2.json).

## What a user can do locally

The [JupyterLab trial](JUPYTER_VALIDATION.md) demonstrated a persistent PTY, full-screen editing, terminal splits, conflicting writes, Git, dashboard and scrollback recovery. The [CPU project](WORKFLOW_VALIDATION.md) used Studio file operations, PTYs and two nbclient notebooks. It classified 141/150 held-out examples correctly, with log loss 0.2150067. After restoration all 20 hashes and 24 metric rows were checked and the rerun agreed. A [MuJoCo simulation](evidence/rc1-audit/physics.json) produced 80 frames and [played in the IDE](evidence/rc1-audit/video.png). No workflow engine was added.

## Remaining validation in order

1. Reduce the delay during rapid input on [Kaggle CPU](KAGGLE_VALIDATION.md), test clean kernel restart and review synchronized widget state before any authentication.
2. Extend [reduced Colab](COLAB_VALIDATION.md) validation to long idle periods, refresh, kernel restart and interrupted transfers. Verify full-mode permission and compute-unit balance before any terminal or agent check. No standalone Phase 1 feasibility reports were present.
3. Only when policy and data handling permit, use the [agent procedure](AGENT_VALIDATION.md). The account owner must complete official sign-in and native approvals. Verify the actual tasks and cloud files. Retain private sanitized screenshots, console output and JSON for each environment.
4. Resolve the optional dependency support decision, the external restart limitation, ARM64 verification, owner placeholders, naming and remote CI before reconsidering publication.

## GPU check

**BLOCKED.** No local NVIDIA device was available. Hosted CPU acceptance for unrestricted use was incomplete, so neither hosted accelerator was provisioned. After CPU acceptance use an eligible accelerator only for the short experiment. Reserve ordinary GUI tests for CPU. Check free memory first. Use [gpu_demo.ipynb](../notebooks/gpu_demo.ipynb) only where a terminal is permitted. Otherwise run the small PyTorch calculation in a notebook cell if permitted. Stop if the runtime is shared or lacks headroom.

```python
import subprocess, torch, time

def sample():
    print(subprocess.check_output([
        "nvidia-smi",
        "--query-gpu=index,name,utilization.gpu,memory.total,memory.used,memory.free",
        "--format=csv,nounits"
    ], text=True))
    print(studio.request("res.snapshot")["sample"]["gpu"])

print(torch.cuda.is_available(), torch.cuda.device_count())
sample()
for i in range(torch.cuda.device_count()):
    with torch.cuda.device(i):
        print(i, torch.cuda.get_device_name(i), torch.cuda.mem_get_info())
        if torch.cuda.mem_get_info()[0] < 512 * 1024**2:
            continue
        x = torch.randn(1024, 1024, device=f"cuda:{i}")
        time.sleep(3.1)
        for _ in range(20):
            y = x @ x
        torch.cuda.synchronize()
        sample()
        del x, y
time.sleep(3.1)
sample()
```

Record device mapping and any visibility restrictions. Compare each Resources row and count with nvidia-smi. Convert MiB to bytes. The runtime samples used and total memory with a three-second GPU cache. An estimate from total minus used may differ from driver-reported free memory. Torch allocator readings are process-specific. Note sample times, missing fields, driver reservations and short utilization spikes. Capture the dashboard, end the session and release quota. A parser fixture cannot validate live metrics.
