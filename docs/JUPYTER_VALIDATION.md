# JupyterLab validation on Linux

On 2026-12-13 a disposable JupyterLab 4.6.7 server ran the installed wheel on a loopback interface. Playwright drove Chromium 159 against a real notebook. The [standard suite](evidence/rc1-audit/browser.json) covers the IDE and [extended run](evidence/rc1-audit/interactive.json) covers the PTY, media and restart. Both browser suites used the [audited wheel](evidence/rc1-audit/final.sha256). See [measurements](BENCHMARKS.md) for environment and methodology.

## What worked

* The launch cell displayed a connected React workspace. JavaScript events reached Python through anywidget, then Rust through framed standard input. Return traffic and terminal events reached the browser. The feasibility test checked the active frontend. A separate three-byte binary echo with a synchronous Rust ping completed 100/100 times.
* In Bash we ran `pwd`, `ls -la`, `whoami`, `uname -a`, `python --version`, `git --version` and `tty`. The terminal reported /dev/pts and passed TTY checks for stdin and stdout. After creating and entering kernelstudio-test, a separate export of KS_TEST persisted as 123 with the same working directory. Vim saved 14 bytes. Ctrl+D exited Python, Ctrl+C interrupted sleep and the shell executed the next command.
* The harness exercised ANSI output, UTF-8, read prompts, multiline Bash, history, Tab completion, exactly one insertion per clipboard paste, two tabs, [split panes](evidence/rc1-audit/split.png), viewport changes and stty. It confirmed an OSC 52 sequence left the clipboard unchanged. In a separate run a double-click selection copied the expected terminal word with Ctrl+Shift+C. Exact ANSI color and precise cell geometry were not asserted.
* The [editor](evidence/rc1-audit/03-editor.png) showed Python highlighting. Ctrl+S, dirty state, undo, redo, shell-verified autosave and multiple editor tabs worked. With an unsaved buffer a terminal write triggered a [conflict](evidence/rc1-audit/04-conflict.png). Compare and reload preserved the external change. The browser displayed CSV statistics, [curves](evidence/rc1-audit/08-experiments.png), images, video and [CPU resources](evidence/rc1-audit/09-resources.png). A local commit succeeded.
* A command sent after a six-second sleep cell displayed BUSY returned in 160 ms. This kernel accepted input during the cell. Other widget managers may queue input. Refresh followed by relaunch and selecting the original tab replayed scrollback. A [second browser tab](evidence/rc1-audit/14-reconnected.png) took ownership and the first yielded until explicitly reactivated.
* Kernel → Restart Kernel in JupyterLab followed by relaunch produced zero previous terminals. Kernel shutdown removed the runtime. The extended run recorded no console errors. Starting a restart outside the page through the Jupyter server API was a separate [failure](evidence/rc1-audit/api-restart.json). The page did not become idle in 90 seconds. ipykernel logged an invalid subshell ID. This evidence does not isolate a KernelStudio defect. Use the Lab menu and relaunch after restart.

## Feasibility notebook

[All seven code cells](evidence/rc1-audit/jupyter-cells.json) from feasibility_jupyter.ipynb ran in order in a disposable Lab notebook with the Markdown omitted. The installer selected c4ad9163, the saved report matched its SHA-256, 100 binary replies arrived, the 14 automated checks passed and the runtime closed. The manual observation fields were left unset. These nested checks are excluded from the aggregate count.

## Limits and reproduction

The [filesystem and stress checks](STRESS_TEST_REPORT.md) exercise upload, download, rename, copy, deletion, large reads and read-only root enforcement below the GUI. A 7 MiB text read was refused. Browser responsiveness for every large file format and drag-and-drop remain unverified. The [Kaggle trial](KAGGLE_VALIDATION.md) separately verified refusal of writes to its actual input root. [Agent first screens](AGENT_VALIDATION.md) do not establish authenticated development.

1. Install the exact wheel in a fresh Linux environment with JupyterLab. Set KERNELSTUDIO_WHEEL to the absolute wheel path. Open [feasibility_jupyter.ipynb](../notebooks/feasibility_jupyter.ipynb) in a fresh kernel, run one cell at a time and leave the optional agent list empty. Confirm Connected and wait for 100/100 before requesting the report. Inspect the network result separately. Close and save the JSON.
2. For automation see [development](DEVELOPMENT.md) and [the browser test](../e2e/jupyter.mjs). Use a fresh disposable path with scripts/e2e-workspace.sh for each run. It resets the fixture. Keep the loopback server and browser test in a separate home with no real credential files. Set JUPYTER_URL, JUPYTER_TOKEN and OUT privately.
3. For [interactive.mjs](../e2e/interactive.mjs), copy [pendulum.py](../e2e/pendulum.py) and the workflow's loss.png into that fixture root. Install Vim, Mesa EGL, MuJoCo, the ffmpeg executable and Matplotlib. Run `node e2e/interactive.mjs`. Do not overlap the standard suite's global process check with other Studio sessions.

## Windows Chrome audit follow-up

After the hosted transport change, the [standard browser suite](evidence/colab-cpu-2026-12-13/jupyter-browser.json) passed all 28 checks and the [interactive suite](evidence/colab-cpu-2026-12-13/jupyter-interactive.json) passed 12 groups against fb6bdd9f. These two suites used the isolated local Linux JupyterLab harness. Hosted evidence was collected separately in Windows Chrome.
