# Measurements

## RC2: terminal input latency, 2026-12-14

Keystroke-to-echo latency in the IDE terminal, measured in local
JupyterLab 4.6.7 with headless Chromium (`e2e/responsiveness.mjs`).
Each run took 40 samples idle and 40 during a 30-second cell, on the
installed rc2 wheel. The host is the one described under *Local
measurements* below. Values are milliseconds.

| ipykernel | Run | Idle p50 / p95 / p99 / max | Busy cell p50 / p95 / p99 / max |
|---|---|---|---|
| 7.3.0 | 1 | 66 / 83 / 94 / 94 | 61 / 78 / 82 / 82 |
| 7.3.0 | 2 | 63 / 81 / 90 / 90 | 61 / 71 / 84 / 84 |
| 7.3.0 | 3 | 63 / 70 / 86 / 86 | 61 / 73 / 81 / 81 |
| 7.3.0 | final | 65 / 75 / 82 / 82 | 61 / 81 / 89 / 89 |
| 7.4.0 | 1 | 65 / 79 / 80 / 80 | 60 / 74 / 79 / 79 |
| 7.4.0 | 2 | 64 / 75 / 82 / 82 | 64 / 76 / 89 / 89 |
| 7.4.0 | 3 | 63 / 83 / 86 / 86 | 60 / 77 / 80 / 80 |
| 7.4.0 | final | 62 / 76 / 77 / 77 | 64 / 89 / 93 / 93 |

Runs 1 to 3 used the first rc2 build; *final* used the release build,
which differs only in one help sentence. With rc1 on ipykernel 7.4.0, two of three runs stalled for the whole
busy cell (29,803 and 30,770 ms). The cause, the reproduction and all
runs are in [IPYKERNEL_LATENCY.md](IPYKERNEL_LATENCY.md). Kaggle and
Colab were not measured with rc2. Step 8 of the quickstart notebooks
records it there.

# RC1 measurements on 2026-12-13

| Target | Installation | Startup and interaction | Resources |
|---|---|---|---|
| JupyterLab, local CPU | Four Linux installs below | Chromium and direct IPC measured separately | Rust process only |
| Kaggle CPU | Verified digest | Stock widgets, binary probe and PTY | cgroup snapshot |
| Colab CPU | Verified digest | Binary probe and reduced workspace | cgroup snapshot |
| Both GPU targets | BLOCKED | BLOCKED | BLOCKED |

## Hosted measurements

Both trials ran in Windows Chrome 159.0.8154.59 with Python 3.13.18, anywidget 0.9.21 and Linux x86_64 glibc 2.39. For c4ad9163 the nearest-rank p50, p95 and p99 over 100 samples in milliseconds were

| Host | Path | p50 | p95 | p99 |
|---|---|---:|---:|---:|
| [Kaggle](evidence/kaggle-cpu-2026-12-13/report.json) | Python to Rust | 0.156 | 0.228 | 0.385 |
| [Colab](evidence/colab-cpu-2026-12-13/initial.json) | Python to Rust | 0.250 | 4.267 | 7.010 |
| Colab | Independent binary anywidget, Python and Rust ping | 366.5 | 702.6 | 904.9 |

Kaggle used AMD EPYC 7B12, 4 visible CPUs, a 30 GiB limit, Linux 6.18.55+ and ipywidgets 8.1.5. Colab used Intel Xeon 2.20 GHz, two visible CPUs, a 13,605,818,368-byte limit, Linux 6.6.159+ and ipywidgets 7.7.1. The shutdown checks took 117.3 and 119.7 ms respectively. Kaggle returned zero binary samples on c4ad9163. See the 7bdd84e3 follow-up below. The Colab binary probe sends its response inline. It cannot measure delayed IDE events. No hosted terminal echo, file percentiles, separate cold and warm startup, isolated install or per-process utilization series were collected.

## Local measurements

The following local results are from one Intel Core i5-1335U host, 12 logical CPUs visible, about 5.8 GiB RAM, Linux x86_64 6.18.58.1-microsoft-standard-WSL2, glibc 2.35. Browser tests used Python 3.10.12, JupyterLab 4.6.7, jupyter-server 2.21.2, ipykernel 7.3.0, ipywidgets 8.1.9, anywidget 0.11.0 and headless Chromium 159.0.8154.58 over localhost. Direct benchmarks ran without a browser on the same host and interpreter. Results vary with machine load.

## Installation and footprint

[Initial audit wheel](evidence/rc1-audit/final.sha256) size was 3,684,193 bytes. The executable was 6,813,096 bytes. The JS and CSS bundles were 1,624,051 and 27,902 bytes, about 516.1 and 6.2 kB gzipped. The [size checks](evidence/rc1-audit/build.log) use decimal kB.

| Docker image, x86_64 | Python | glibc | pip seconds |
|---|---|---|---:|
| python:3.9-slim-bookworm | 3.9.25 | 2.36 | 42.337 |
| python:3.12-slim-bookworm | 3.12.16 | 2.36 | 26.147 |
| ubuntu:22.04 | 3.10.12 | 2.35 | 18.690 |
| python:3.9-slim-bullseye | 3.9.23 | 2.31 | 15.672 |

[Install log](evidence/rc1-audit/install.log) records one timed pip invocation per image including dependencies. Image pulls and system packages are excluded. Each container had a two-CPU and 768 MiB cap. Network time and concurrent machine load contributed. No compiler, Rust, Cargo or Node was on PATH. The last image lacked Git. All four passed dependency, import, terminal, file, experiment, archive and shutdown checks. The manylinux2014 tag indicates a glibc 2.17 target. The oldest tested was 2.31. No musl or ARM execution.

## Response time

Milliseconds. [Runtime data](evidence/rc1-audit/runtime-final.json) came from [validation.py](../bench/validation.py) against ccbc4774, with the same Rust executable and runtime bridge as the final package. [Payload comparison](evidence/rc1-audit/packaging.json) lists the differences. Browser tests used the final wheel. Quantiles use nearest rank for direct timings and the [independent browser probe](evidence/rc1-audit/interactive.json). A dash means too few samples for p99.

| Operation | Samples | p50 | p95 | p99 |
|---|---:|---:|---:|---:|
| Browser binary comm → Python → Rust ping and back | 100 | 54.4 | 64.0 | 366.2 |
| Browser key to exact visible terminal prefix | 100 | 71.7 | 90.5 | 181.4 |
| Python → Rust ping and back | 100 | 1.132 | 2.145 | 2.924 |
| Shell command reply through runtime, rotating ten PTYs | 100 | 1.125 | 2.637 | 5.349 |
| Minimal Python pty.fork shell reply | 100 | 0.772 | 1.562 | 3.330 |
| PTY resize RPC | 100 | 0.416 | 0.615 | 0.730 |
| List 500 of 1,000 files | 100 | 5.329 | 8.765 | 10.330 |
| List 500 of 10,000 files | 100 | 14.393 | 26.560 | 31.768 |
| Save 4 KiB with revision check after first write | 100 | 3.937 | 11.465 | 17.209 |
| Warm runtime start | 30 | 5.213 | 8.765 | — |
| Shutdown and PID check | 31 | 115.915 | 117.431 | — |

First process start was 18.536 ms without flushing OS caches. [Shift+Enter to Connected](evidence/rc1-audit/browser.json) was 2,382 ms in the final standard run. The terminal's ten keystrokes had a reported median of 76 ms (sixth ordered sample), p90 of 89 ms and a maximum recorded wait of 3,004 ms. That sample reached the three-second polling limit. Its actual echo latency is unknown. The existing test gates the median, so it passed despite the outlier. The 30 MB burst finished in 2.511 seconds with a 67 ms worst frame gap. The separate probe uses a three-byte buffer and synchronous Python handler. It excludes IDE rendering and batching. The Python reference uses one bare Bash PTY without framing, supervision or the widget. It was faster here. No Rust speed advantage is established.

A [separate echo run](evidence/rc1-audit/ordered-echo.json) typed four sequences of 25 characters, clearing each line with Ctrl+U. Playwright sent the next character only when the visible prompt ended with the complete expected prefix. All 100 matched within 239.2 ms each, using a five-millisecond polling interval. The earlier outlier remains unexplained. Percentiles from 100 observations give a limited view of the tail.

## Load

Idle Rust RSS was 5.3 MiB. Four and ten shells raised it to 6.61 and 7.32 MiB, excluding child RSS. CPU use over six seconds rounded to 0% idle and 0.17% of one core with two-second resource sampling. Four simultaneous 5 MB streams produced 18.6 MB/s in aggregate, with peak sampled runtime RSS of 26.3 MiB. A 16 MiB transfer reached 61.2 MiB/s upload and 118.4 MiB/s download. See [stress limits](STRESS_TEST_REPORT.md) and the [earlier performance study](PERFORMANCE.md).

## Relay rebuild

The fb6bdd9f wheel is 3,684,570 bytes. The [JupyterLab rerun](evidence/colab-cpu-2026-12-13/jupyter-browser.json) measured 3,379 ms to connect, median echo 93 ms, p90 134 ms and 5,605 ms for a 30 MB flood with an 83 ms maximum frame gap. See the [additional browser run](evidence/colab-cpu-2026-12-13/jupyter-interactive.json) and [bundle build](evidence/colab-cpu-2026-12-13/colab-js.log). These are separate trials under different load.

On the fresh Colab CPU VM, [fb6bdd9f](evidence/colab-cpu-2026-12-13/report.json) had the same reported CPU model, architecture, OS, Python and widget versions as the first run. Its independent binary probe took **361.7 / 588.4 / 668.5 ms** at p50/p95/p99 and direct Python to Rust ping took **0.139 / 0.251 / 1.260 ms** using the same 100-sample nearest-rank method. The final close check took 119.9 ms. The binary probe exercises inline replies and omits the IDE's callback retrieval delay. The two sessions cannot establish a causal speedup.

The [compiler-free follow-up](evidence/colab-cpu-2026-12-13/compiler-free.log) installed fb6bdd9f in the four images in the same table order. Pip took 50.979, 37.665, 26.179, 20.122 seconds respectively. Each run was limited to one CPU, 768 MiB and 100 processes. Apt setup was outside the timer. Network and machine load varied.

## Kaggle 7bdd84e3 follow-up

[100 samples per path](evidence/kaggle-adapter/report.json) in Windows Chrome on Kaggle CPU, Linux x86_64, four visible cores, 30 GiB, Python 3.13.18. Nearest-rank p50/p95/p99 in ms were 405.4 / 494.6 / 511.1 for three bytes through stock widgets, base64 and Rust ping, and 0.1674 / 0.2365 / 0.3325 for direct Python to Rust. Close took 218.3 ms. These are separate from key echo.
