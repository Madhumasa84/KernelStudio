# Troubleshooting

Start with the built-in diagnostics. They print the provider, transports,
feature gates with reasons, resources, and a runtime self-test:

```bash
python -m kernelstudio doctor            # add --network to test internet access
python -m kernelstudio capabilities
```

In a notebook: `kernelstudio.current().diagnostics()`.

## The IDE does not appear

* **"Loading widget…" or nothing at all.** The notebook frontend is not
  rendering widgets. Check that `anywidget` and `ipywidgets` are installed
  in the kernel's environment (`pip show anywidget ipywidgets`). Restart the
  kernel after installing, then reload the page.
* **Kaggle** reported `No version of module anywidget is registered`
  even when both Python packages were present. The [Kaggle trial](docs/KAGGLE_VALIDATION.md)
  now uses built-in widgets. If echo stalls, inspect the last operation and use `studio.show()` to reopen the view. Do not blindly repeat commands.
* **Colab** uses the custom widget manager. If detection fails, use
  `kernelstudio.launch("colab")` to retain reduced-mode restrictions.
  Check `studio.frontend_status()["confirmed"]` after the explorer loads.
  If the status stays false, compare the wheel digest with the [tested rebuild](docs/evidence/colab-cpu-2026-12-13/SHA256SUMS).
  After a long idle period, refresh the explorer and verify any unsaved
  changes against disk before resubmitting a write.
* **JupyterLab older than 4 / Notebook older than 7** may need the
  `jupyterlab_widgets` / `widgetsnbextension` packages matching ipywidgets 8.
* **The cell shows `[*]` and nothing happens.** The kernel is still starting
  or busy with another cell. Wait until it is idle.
* **The IDE appears but stays on "Connecting", then says "No reply from the
  notebook kernel", while no cell is running.** Check the browser console
  for `[anywidget] Failed to initialize model.` anywidget 0.11 gives a widget
  two seconds to initialize. If the page was busy for longer at that moment
  (a slow device, a large notebook still rendering), the widget no longer
  receives messages from the kernel, and running the cell again does not
  help. Reload the page, then run the cell with `kernelstudio.launch()`
  again. Seen once in about 15 local runs of the kernel-restart browser test.

## "This view is inactive" / "Use it here"

The session is live in one view at a time: the first one shown, or the one
you most recently focused. Another tab or a re-rendered output shows
"inactive". Click **Use it here** to move the session to that view.
Terminals and scrollback come with it.

## IDE actions wait while a notebook cell runs

Some notebook frontends queue actions while the kernel is busy. In
JupyterLab 4.6 with ipykernel 7.3 or 7.4, terminal input works during a
running cell. Before 0.1.0rc2, ipykernel 7.4 could hold every keystroke
until the cell finished (docs/IPYKERNEL_LATENCY.md). Upgrade KernelStudio
if you see that. Elsewhere, run long jobs in a KernelStudio terminal
instead of a notebook cell (**Run current file**), or wait for the cell to
finish.

## "Notebook kernel restarted. Reload the page and relaunch KernelStudio."

The notebook kernel was restarted from outside this page, for example from
another browser tab or through the Jupyter server's REST API. JupyterLab
cannot reconnect existing widgets to the new kernel, and no widget can work
around that. Reload the page (the IDE's **Reload page** button does that),
then run the cell with `kernelstudio.launch()` again. Restarting from
JupyterLab's own **Kernel** menu does not need a reload.

If the IDE says **No reply from the notebook kernel**, a long-running cell
may be holding the IDE's messages: they arrive when it finishes. If no cell
is running, the kernel was probably restarted elsewhere. Reload and
relaunch.

## Typing in the terminal feels slow

The runtime echoes in about 1.5 ms. In stock JupyterLab, keystrokes take
about 60 ms to appear, because jupyter_server does not set `TCP_NODELAY` on
kernel websockets and Nagle's algorithm waits for the browser's delayed ACK
(docs/PERFORMANCE.md). On a **self-hosted** Jupyter server you can turn it on:

```bash
jupyter lab --config bench/jupyter_nodelay_config.py
```

That brings typing latency to about 27 ms. Hosted platforms (Kaggle, Colab)
run their own servers, so this cannot be changed there.

On **Kaggle** every key typed in the terminal takes a round trip of the
notebook's widget link before it shows, about half a second in the recorded
session. Use the **command line** under the terminal instead: what you type
there shows at once, and Enter sends the whole line. Up and Down recall
earlier lines, and Ctrl+C on an empty line interrupts the running program.

* Click the terminal itself for full-screen programs, Tab completion and
  anything the terminal must not show, such as a password: the command line
  shows what you type.
* The command-line button below the list of terminals turns it on and off
  on any platform.
* `studio.frontend_status()["transport"]`, run in a notebook cell, shows
  where the time goes: `queue_ms` in the browser, `link_ms` in Kaggle's
  widget link, `kernel_ms` in Python.
* While a notebook cell runs, Kaggle's kernel handles nothing else, so
  terminal input waits for the cell to finish.

## A feature is greyed out

Every disabled feature says why (hover it, or see `capabilities`). Common
reasons:

* **Colab: terminal and agents disabled.** This is reduced mode on
  free-of-charge runtimes (COMPATIBILITY.md). Only with permission and a positive compute-unit
  balance, use `kernelstudio.launch(colab_paid_runtime=True)`.
* **Internet switched off (Kaggle).** Agent installs, `git clone/pull/push`,
  model and dataset downloads need internet. Turn it on in the notebook's
  settings if the competition allows it.
* **No `git`.** Install git in the environment.

## The runtime stopped or will not start

* "kernelstudio-runtime was not found": the wheel's binary is missing.
  `pip install --force-reinstall kernelstudio`, then restart the kernel.
* "protocol mismatch": a different version of the runtime was found
  (`KERNELSTUDIO_RUNTIME` or `PATH`). Unset `KERNELSTUDIO_RUNTIME` and
  reinstall.
* Restart it from the command palette (**Restart KernelStudio runtime**)
  or with `studio.restart()`. Terminals and running programs stop.
  Files and experiments are kept.
* Kernel restart always stops the runtime and everything it started.
* On a shared server or a JupyterHub, the kernel may be stopped after it
  has been idle for a while (the administrator sets how long). The IDE
  does not count as use once its page has been closed or hidden for two
  minutes, so a program you left running in a terminal can be stopped with
  the kernel. Ask your administrator which limits apply.
* `studio.diagnostics()` includes the runtime's last log lines
  (`runtime.log_tail`).

## Terminals

* **`python` or `pip` in a terminal is not the notebook's.** Terminals put the
  kernel's virtualenv or conda environment first on `PATH`. But a shell
  startup file that rewrites `PATH` (`pyenv init`, `conda init` in
  `~/.bashrc`) runs afterwards and wins. Use `$KERNELSTUDIO_PYTHON -m pip …`
  to be sure, or adjust your startup file.
* **"output was too fast; showing the most recent scrollback".** A program
  printed faster than the browser could render. KernelStudio kept it running
  and showed the newest 256 KiB instead of the backlog. Redirect very large
  output to a file.
* **Ctrl+C does not stop a program.** Some programs ignore SIGINT. Use the
  process manager: **Terminate** sends SIGTERM to the process group, and
  **Kill** sends SIGKILL after confirmation.
* **Copy and paste:** Ctrl+Shift+C / Ctrl+Shift+V (Cmd+Shift on macOS).

## Coding agents

* **Agent not detected.** Install it from the agents panel (the exact
  command is shown and needs confirmation), or install it yourself. Agents
  are searched on `PATH` and in common per-user locations (`~/.local/bin`,
  `~/.npm-global/bin`, `~/.claude/local`, `~/.opencode/bin`,
  `~/.cargo/bin`). **Detect again** in the agents panel re-scans, and the
  list also refreshes after an install.
* **Sign-in.** Each agent signs in its own way: Claude Code by browser
  link, Codex with `codex login --device-auth`, others by API keys. Put API
  keys in your notebook platform's secrets manager, not in workspace files.
  KernelStudio never reads or stores agent credentials.
* **Agents overwriting each other.** Launch each one in its own Git
  worktree (option in the launch dialog). Review and merge branches
  yourself. Nothing is merged automatically.
* **"File changed on disk".** An agent edited a file you have open with
  unsaved changes. Choose **Compare**, **Reload from disk** (take the
  agent's version) or **Overwrite with mine**.

## Git

* **Push or pull asks for credentials.** Remote operations run in a visible
  terminal so your credential helper, SSH agent or `gh auth` can prompt
  there. KernelStudio never stores credentials.
* **"Please tell me who you are".** When a commit fails for this reason,
  the Git panel asks for a name and email and sets them for the repository
  (`user.name` / `user.email`).

## Export and restore

* **A file is marked "never exported".** It matches a credential pattern
  (`.env`, keys, agent sign-in files). That is deliberate. Use
  `.env.example` for templates.
* **A file is flagged "looks like a secret".** Its content matches a token
  pattern. Remove the secret, or include it explicitly
  (`allow_flagged=["path"]`) if it is a false positive.
* **Restore refuses an archive.** Only archives made by KernelStudio, with
  valid names, checksums and sizes, are restored. The message names the
  problem.
* **Restore says files exist.** Pass `overwrite=True` (you will be asked to
  confirm in the IDE) or restore into another folder (`dest="restored"`).

## Models and datasets

* **Gated model: 401/403.** Accept the model's terms on its Hub page, then
  sign in: `huggingface-cli login` in a terminal or an `HF_TOKEN` secret.
* **Not enough disk space.** Downloads check free space first. On Kaggle,
  `/kaggle/working` is limited, so download to `/kaggle/temp` when you do
  not need to keep the files.
* **Parquet preview unavailable.** Install the `data` extra:
  `pip install "kernelstudio[data]"`. The optional extras need Python 3.11
  or newer. On Python 3.9 and 3.10 they install nothing, because their
  dependencies have unfixed security advisories there
  (docs/SECURITY_AUDIT.md).

## Experiments

* **Runs from a script do not appear.** Scripts started in a KernelStudio
  terminal inherit `KERNELSTUDIO_DATA_DIR`, so they write to the same
  database. Scripts started elsewhere should set it, or pass
  `Experiment(..., data_dir=...)`.

## Reporting a problem

Include the output of `python -m kernelstudio doctor`, the platform, and the
browser. For security issues, see SECURITY.md. Do not post them publicly.
