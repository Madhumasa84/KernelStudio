# KernelStudio rc2 hosted CPU validation

Both quickstarts ran cell by cell on December 14, 2026 in Chrome 159.0.8154.59 on Windows, using private notebook drafts. Both platforms verified the rc2 wheel SHA-256 `f5bfb1334004c7713ac80f62e65de2b92b726fdc870986f0721ebfd54c5702d8`.

| Platform | Result | Browser probe p95 |
| --- | --- | ---: |
| Colab free CPU | Observed working in reduced mode. All applicable automated and browser checks passed. | 415 ms |
| Kaggle CPU | All automated quickstart checks passed. Interactive validation failed the terminal responsiveness checks. | 569.4 ms |

The probe measures binary widget round trips. Separate Kaggle terminal trials measured 8.81 s from sending an idle `echo` command to seeing its result and 35.15 s from sending a command during the 30 s busy cell to seeing its result. In a rapid-input trial, the browser submitted per-character events in 0.13 s and the result remained absent at 14 s. These are individual observations, not percentile estimates. Three Kaggle manual observations remain open in the report.

Browser automation exercised the editor shortcut and verified the saved file on disk on both platforms. On Colab, re-running the training cell to record its manual fields exposed a generated-file collision. The existing generated `train.py` was moved aside once, the cell passed on retry, and the temporary recovery line was removed from the notebook before the report was regenerated.

The Colab run used free-tier defaults. Authenticated coding agent tasks, GPU telemetry, ARM64, and hosted GitHub workflows remain unverified. The Kaggle draft session was stopped after the notebook cleanup check passed, and the Colab runtime was disconnected. The validation notebooks and the Kaggle wheel dataset are private.

- [Colab report](kernelstudio-quickstart-colab.json) and [experiment curves](colab-curves.png)
- [Kaggle report](kernelstudio-quickstart-kaggle.json) and [terminal output](kaggle-terminal.png)

## December 15 follow-up

A local Jupyter client sent a standard widget state update to a plain
`ipywidgets.Text` with a Python observer. It measured the time from sending
the update to receiving the observer's output. The busy cell slept for
three seconds and signaled when it started. KernelStudio was absent from
both runs.

| Local kernel and widgets | Idle | Busy, main shell | Busy, separate subshell |
| --- | ---: | ---: | ---: |
| ipykernel 6.17.1, ipywidgets 8.1.5 | 3 ms | 3,013 ms | Unavailable |
| ipykernel 7.3.0, ipywidgets 8.1.9 | 2 ms | 3,016 ms | 4 ms |

The first row uses the package versions reported by Kaggle. Its hosted
diagnostics also report `kernel_subshells: false`. The local comparison
reproduces the main-shell block behind the busy-cell result. It leaves the
separate 8.81 s hosted idle delay unexplained. The stock Kaggle adapter
serializes widget updates and retrieves runtime output through subsequent
kernel callbacks, so hosted timings are needed to measure how much delay
comes from the browser queue, the widget callback and the return path.

The existing local adapter checks passed (three Python tests and one
JavaScript mount test). The rc2 wheel and application code were unchanged.
