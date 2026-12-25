# Performance report: KernelStudio 0.1.0-rc.1

For the independent RC1 measurements, see [Benchmarks](BENCHMARKS.md). The study below predates the audit fixes.

Measured 2026-12-13. Machine: Linux 6.18 under WSL2, 12 cores, 5.8 GB RAM, no
GPU, Python 3.10, release build of the runtime. Notebook numbers: JupyterLab
4.6.7, jupyter_server 2.21.2, headless Chromium 158, all on localhost.
Hosted platforms (Kaggle, Colab) put their own proxies between browser and
kernel. Their numbers have not been measured.

These numbers describe this release on this machine. They are not
comparisons with other products, and no claim of superiority is made.

## How to reproduce

| What | Command | Raw results |
|---|---|---|
| Runtime: startup, memory, CPU, terminals, listing, large files | `python bench/runtime_bench.py` | `bench/results/runtime-2026-12-13.json` |
| Terminal throughput, one terminal | `python bench/term_throughput.py 30` | below |
| Two agents at once | `python bench/agents_concurrency.py` | `bench/results/agents-2026-12-13.json` |
| Keystroke latency breakdown | `bench/echo_latency.py`, `e2e/latency.mjs` | `bench/results/latency-2026-12-13.md` |
| In-browser behavior (launch, flood, reconnect) | `e2e/jupyter.mjs` | `docs/evidence/jupyterlab-2026-12-13.json` |
| Memory of a Python language server | `python bench/lsp_memory.py` | below |
| Artifact sizes | `python scripts/check_budgets.py frontend` / `wheel dist/*.whl` | enforced in CI |

## Budgets and measurements

No earlier implementation existed to compare against (Phase 1 was built in
this phase). Budgets are set from this release's first measurements with
headroom, so a regression is visible. Size budgets are enforced in CI.
Timing budgets are checked with the benchmarks on a known machine, because
CI runners vary too much.

| Metric | Budget | Measured | Status |
|---|---|---|---|
| Runtime start (spawn → `welcome`) | ≤ 50 ms p90 | 4.6 ms median, 5.8 ms p90 (20 runs) | within |
| IDE start in JupyterLab (Shift+Enter → connected UI) | ≤ 2 s | 916–1484 ms (3 runs) | within |
| Wheel size (manylinux2014 x86_64) | ≤ 6.0 MB | 3.78 MB (runtime binary 6.8 MB uncompressed) | within, CI-enforced |
| Frontend `index.js` | ≤ 1750 kB raw, ≤ 560 kB gzip | 1697 kB, 540 kB gzip (level 9); Python language servers added 25 kB (9 kB gzip) | within, CI-enforced |
| Frontend `index.css` | ≤ 60 kB raw, ≤ 15 kB gzip | 32.8 kB, 7.2 kB | within, CI-enforced |
| Runtime idle memory | ≤ 20 MB RSS | 5.4 MB | within |
| Runtime idle CPU | ≤ 1 % of a core | 0.1 %; 0.3 % with the resource dashboard open (2 s sampling) | within |
| Runtime peak memory under load | ≤ 64 MB RSS | 25.5 MB with four 30 MB floods; 35.7 MB after a 512 MB upload and download | within |
| Echo latency, runtime only (no browser) | ≤ 10 ms p90 | 1.5 ms median, 2.3 ms p90 | within |
| Echo latency while four other terminals flood | ≤ 150 ms p90 | 45.7 ms median, 64.7 ms p90, 67.9 ms max | within |
| Terminal throughput, one terminal, runtime + Python client | ≥ 30 MB/s | 53–59 MB/s (30 MB, 3 runs) | within |
| Terminal throughput, four terminals at once | ≥ 30 MB/s aggregate | 61.9 MB/s; each terminal finished in 1.62 s | within |
| 30 MB flood rendered in the browser | ≤ 10 s, worst frame gap ≤ 150 ms | 2.8–3.1 s, worst frame gap 67–117 ms (3 runs) | within |
| Keystroke → rendered echo in the browser, JupyterLab | ≤ 100 ms median | 78–88 ms median, 86–98 ms p90 in the 3 release runs (stock jupyter_server, test polls every ~5 ms); ~27 ms with TCP_NODELAY (separate measurement, `bench/results/latency-2026-12-13.md`) | within |
| `fs.list`, first page of 500 | ≤ 50 ms at 10k entries, ≤ 1 s at 100k | 3.3 ms (1k), 16.4 ms (10k), 190 ms (100k) | within |
| Download (chunked read, 4 MiB chunks) | ≥ 50 MB/s | 134–278 MB/s (512 MB) | within |
| Upload streaming (1 MiB chunks) | ≥ 20 MB/s | 26–44 MB/s in full runs; 100–280 MB/s isolated | within |
| Two agents launched together, time to first screen | ≤ 10 s each | Claude Code 1.3–6.0 s, Codex CLI 0.9–1.3 s (2 runs) | within |
| Shell echo with two agents open | ≤ 10 ms p90 | 1.55 ms median, 1.94 ms p90 | within |

## Notes on the numbers

**Keystroke latency in the browser.** The runtime echoes in about 1.5 ms.
A round trip through the kernel's comm takes about 6.6 ms with no
KernelStudio involved. The rest of the ~60 ms in JupyterLab is a Nagle
stall: jupyter_server does not set `TCP_NODELAY` on kernel websockets, so the
echo waits for the browser's delayed ACK (~40 ms). KernelStudio cannot change
this from inside the kernel. Self-hosted Jupyter can
(`bench/jupyter_nodelay_config.py`, see TROUBLESHOOTING.md), which brings it
to ~27 ms. The e2e suite reports 67–79 ms medians because it also includes
its own polling.

**Upload finishing.** `fs.upload_finish` fsyncs the file before renaming it
into place, so a completed upload survives a crash. On this machine's WSL2
disk, fsync of a 512 MB file took 4.8–7.3 s, and once 11.6 s while other
dirty data was being written. ext4's ordered mode makes an fsync wait for
other files' data too. This runs on the blocking thread pool, so terminals
and other requests are not delayed. The "upload streaming" figure excludes
it, and the raw results report it separately (`upload_finish_fsync_ms`).
Upload throughput varies a lot between runs here (page-cache pressure in a
5.8 GB VM). Downloads read from the page cache and are steadier.

**Directory listing** reads and sorts every entry of the directory once per
request, so the first page of a 100,000-entry directory costs 190 ms. The
explorer is virtualized and pages at 500 entries, so the browser never holds
more than it shows.

**Agent memory** belongs to the agents: Claude Code used 123 MB and Codex CLI
197 MB (5 processes) on their first-run screens. The runtime stayed at
6.7 MB with both open.

**Browser throughput** (about 6–7 MB/s for the 30 MB flood) is bounded by
the notebook comm and xterm.js rendering, not by the runtime (53–59 MB/s).
Flow control keeps the page responsive: the worst gap between frames during
the flood was 67 ms.

**Python language servers** (2026-12-25, `bench/lsp_memory.py`, on a 12-core
WSL2 machine with 6 GB of memory). Three files of this repository's Python
package were open. The figures are resident memory, added up over the two
processes that each server runs as.

| Server | Files open | After the idle stop |
|---|---|---|
| basedpyright 1.40.3 | 395–491 MB (4 runs) | no process left |
| python-lsp-server 1.15.0 with its plugins | 111 MB (1 run) | no process left |
| jedi-language-server 0.47.0 | 115–116 MB (3 runs) | no process left |

* With the normal ten minutes, basedpyright ended 603 s after its last file
  was closed (1 run). The other runs shortened the wait to 2 s.
* The runtime itself took 5.2–5.5 MB before a server started, 7.0–8.0 MB
  with one, and 4.6–7.6 MB after.
* The first problems, completion and hover together took 2.2–3.4 s from the
  start of a server, and up to 9.5 s while other tests used the machine.
* A larger project needs more. basedpyright's suggestions of names that are
  not imported yet read every file: with 4,000 files that took 2.3 GB and
  more than 14 s, so they are turned off.

## Optimizations made during this phase

| Change | Effect (before → after) |
|---|---|
| Merge already-queued PTY output into one frame (`term.rs`) | Four concurrent 30 MB floods: 4.64 s → 1.94 s; runtime CPU 4.21 s → 2.13 s; frames per 30 MB 8.4k → 5k; echo latency under flood: median 57 → 46 ms, max 75 → 68 ms |
| Acks for small output held up to 200 ms, with `ACK_SLACK` resync | Halves kernel status traffic while typing. The first version regressed the browser flood (4.3–5.0 s → 6.1–6.9 s). ACK_SLACK restored it to 4.4–5.1 s |
| Terminal replay with recorded sizes | Correct redraw after reconnect, no extra cost while streaming |
| Relay batching (~16 ms, ≤256 messages, ≤4 MiB) and binary comm buffers | A busy terminal costs a few comm messages per second instead of thousands; no base64 |
| Resource sampling only while subscribed, interval ≥ 1 s, GPU query cached 3 s | 0.1 % idle CPU; 0.3 % with the dashboard open |
| inotify watches only on expanded folders, bounded polling fallback | No recursive watches of large trees |

Evaluated and not adopted: a 16-slot PTY output channel (no change in
throughput or frame count; the stream task drains the 4-slot channel before
it fills) and 1 MiB pipe buffers (no consistent gain).

## Not measured

* Hosted measurements are now in [the follow-up benchmarks](BENCHMARKS.md).
* Low-end client hardware: the browser numbers come from headless Chromium
  on a 12-core machine.
* GPU metrics collection cost (no GPU on this machine). The `nvidia-smi`
  query is cached for 3 s and runs only while the dashboard is subscribed.
