# 60-second demo video: script

Record in a real Kaggle session (after validation), CPU accelerator, at
1280×800 or larger. Dark theme, font size 14. No real account names or keys
on screen: use a fresh Kaggle account or blur, and sign agents in off
camera.

| Time | Picture | Voice-over / caption |
|---|---|---|
| 0:00–0:05 | Empty Kaggle notebook | "This is a Kaggle notebook. Let's turn it into a development machine." |
| 0:05–0:12 | Type and run `import kernelstudio; kernelstudio.launch()`. The IDE appears in the cell | "One line. No extension, no local IDE, no extra server." |
| 0:12–0:20 | Press Ctrl+Shift+F11 (expanded mode). Open a terminal, run `nproc && free -h && nvidia-smi` | "A real Linux terminal on the notebook's machine." |
| 0:20–0:32 | Open the agents panel, launch Claude Code (already signed in), and ask it to write `train.py` for a small classifier | "Claude Code runs natively, with its own sign-in and approval prompts." |
| 0:32–0:38 | The editor shows `train.py`. Click Run | "Open what the agent wrote, and run it." |
| 0:38–0:45 | Experiments view: the loss curve draws | "Metrics are tracked locally with one line of Python." |
| 0:45–0:50 | Resources view: CPU, RAM and GPU from cgroups | "See what your session really has." |
| 0:50–0:56 | Git panel: stage and commit. Then `studio.export("workspace.zip")` and its review list | "Commit, or export your work without your keys." |
| 0:56–1:00 | Logo, tagline, GitHub URL | "KernelStudio. Open source." |

Do not speed up the terminal or fake latency. If something is slow on
camera, that's the real experience: cut around it instead.
