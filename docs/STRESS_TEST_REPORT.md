# Bounded local stress and recovery

Ran on the Linux Jupyter host only. The table records the first rebuild (898de809). The [repeat on ccbc4774](evidence/rc1-audit/runtime-final.json) used the same limits. Peak sampled RSS was 26.3 MiB and the post-test reading was 23.08 MiB on repeat. The [final browser run](evidence/rc1-audit/browser.json) recorded a 67 ms maximum frame gap. Neither the heavy stress suite nor GPU tests ran on hosted services. Each [Kaggle](KAGGLE_VALIDATION.md) and [Colab](COLAB_VALIDATION.md) CPU notebook completed 20 additional Python requests across four workers. Concurrent agent and hosted GUI stress remain unverified. [Raw benchmark](evidence/rc1-audit/runtime.json), [browser checks](evidence/rc1-audit/original-browser.json), [recovery log](evidence/rc1-audit/recovery.log) and [disk test](evidence/rc1-audit/disk.log) are separate measurements.

| Workload | Limit and observation |
|---|---|
| PTYs | 4 then 10 simultaneous shells, 100 sequential command replies distributed across 10 shells, 100 resize requests, 20 create/close cycles. All ten initial shell PIDs disappeared. Runtime RSS was 6.73 and 7.45 MiB at 4 and 10 shells. |
| Continuous output | Four 5 MB producers plus one echo shell. Source output completed, peak sampled runtime RSS 27.4 MiB, echo maximum 66.53 ms. The benchmark uses a lossy resync policy. It measures work produced, not every byte displayed. |
| Browser burst | 30 MB with stock JupyterLab. The original concurrent run stalled 1,833 ms, exceeding the 1,000 ms ceiling. The first rebuild's worst frame gap was 83 ms. Machine load differed. |
| Files | 1,000 and 10,000 files, 500 entries per page, 100 listings each. Eight workers performed 100 write/read pairs while a watch was subscribed, with Unicode, hidden names and spaces. Also 60 directory levels, empty file, copy, move, delete, search and a 7 MiB text refusal. No assertion of lossless delivery of every notification. |
| Data path | 16 MiB binary upload and download with size checks. Upload finalization took 2,844 ms under I/O load. |
| Experiments | Eight simultaneous openers on each of 15 new databases per test run, plus four processes writing 16,000 metric rows. Repeated on original and revised packages. No database-lock failure observed. Eight exports with four workers also finished. |
| Lifecycle | 31 start/close cycles with PID checks. SIGKILL interrupted a 16 MiB export on a disposable runtime. The previous archive remained valid. No live-job recovery guarantee. |
| Low disk and memory | Network-disabled Docker, one CPU, 256 MiB RAM cap, 64 MiB allocation held by client, 20 MiB tmpfs. Restore refused before extraction and the next ping succeeded. The shared filesystem was never filled. |

Run `timeout 240 python bench/validation.py` in an isolated wheel environment. The benchmark creates temporary directories. The Rust protocol suite separately covers output bursts, flow control, cleanup, and unexpected pipe loss. The editor conflict test uses a terminal writer.

No persistent deadlock was identified. End RSS was 25.07 MiB versus 5.5 MiB idle. The short run cannot separate allocator retention from leaks. The relay now bounds waiting packets at 512 and serialized content at 8 MiB, subject to one packet being admitted when empty. Python object overhead, the active batch and Jupyter queues are additional. Long soaks, independent browser memory profiles, rapid input under sustained pressure, simultaneous authenticated agents, sustained low-memory operation and host-level worker limits remain unverified.

## Kaggle 7bdd84e3 follow-up

The [Kaggle retest](KAGGLE_VALIDATION.md) failed rapid echo. Serialized requests wait for each reply and can accumulate behind earlier keystrokes. The shell processed the commands. The exact delay and automatic recovery were not measured.
