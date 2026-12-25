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
notebook's widget link before it shows, 0.7 to 0.9 seconds in the session of
2026-12-25. Use the **command line** under the terminal instead: what you type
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
* Files that a cell or another program writes appear in the explorer with
  your next action in the IDE. The same holds on Colab after ten quiet
  seconds.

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

## Problems, Format and Run

* **No problems are shown for a Python file.** The check uses `ruff` from
  the notebook's environment, and the **Problems** tab says so when it is
  missing: run `pip install ruff` in a terminal, then save the file or open
  it again. A ruff that only your login shell finds (added to `PATH` in
  `~/.bashrc`) is not used. The check is a setting: **Settings → Check
  Python files for problems (ruff)**.
* **Other problems than on the command line.** The tools read the
  project's configuration from the file's folder upwards (`ruff.toml`,
  `pyproject.toml`), as they do in a terminal started there. Only `.py`
  and `.pyi` files are checked.
* **"no Python formatter is installed" / "rustfmt is not installed".**
  Install the formatter in the notebook's environment (`pip install ruff`,
  `rustup component add rustfmt`). Nothing is installed for you.
* **A file was "saved without formatting".** The formatter could not parse
  the file, and its message is in the **Output** tab. The file is saved as
  you typed it.
* **No completion, hover or type errors in Python files.** They come from a
  language server in the notebook's environment: `pip install basedpyright`
  in a terminal, then **Restart the Python language server** in the command
  palette (Ctrl+Shift+P). The **Output** tab says which server is used.
  * `basedpyright` is used first, then `pylsp`, then
    `jedi-language-server`. Only basedpyright checks types. pylsp reports
    problems only with `pyflakes` installed (`pip install
    "python-lsp-server[pyflakes]"`), and jedi-language-server reports syntax
    errors only.
  * The `pyright` package is not used, because it downloads Node.js the
    first time it starts. basedpyright is built from the same code.
  * Files longer than 300,000 characters are left out.
  * On Kaggle's transport the list opens with Ctrl+Space, not while you type.
* **A package is reported as missing, or its names are unknown.** The server
  looks at the packages of the notebook's Python. A project with a virtual
  environment of its own can name it in `pyrightconfig.json` (`venvPath` and
  `venv`).
* **"… is unknown import symbol" for a file of your own.** basedpyright looks in
  the workspace folder first, then in the installed packages, and only then
  beside the importing file. So `from helper import f` in a subfolder finds an
  installed package called `helper` instead of your `helper.py`; Kaggle's image has
  one. Name the subfolder in a `pyrightconfig.json` in the workspace folder,
  `{"extraPaths": ["my_project"]}`, and restart the language server, or rename the file.
* **A new file or a new package is not known.** A new file is noticed when it is saved
  in the IDE or when its folder is open in the explorer. After `pip install`, restart
  the language server.
* **Completion does not suggest names that need an import.** That would read
  every file of the workspace: with 4,000 files basedpyright took more than
  2 GB of memory. It is turned off.
* **The language server uses too much memory.** basedpyright takes 400
  to 500 MB while Python files of a small project are open. Close them and it stops after 10
  minutes, or stop it in **Processes**, or turn it off in **Settings**. If the
  page is closed with Python files open, it stays until the page is opened
  again or the kernel stops.
* **A dialog "Message from basedpyright", or a second server process.** That
  one belongs to JupyterLab, which starts language servers of its own for
  notebooks when they are installed in the environment JupyterLab runs in.
  With basedpyright 1.40.3, JupyterLab 4.7.0 shows "Received redundant open
  text document command" when a notebook is open in a second tab, also
  without KernelStudio. The message can be closed. To turn JupyterLab's
  servers off, start it with
  `jupyter lab --LanguageServerManager.autodetect=False`.
* **"… has stopped".** The server crashed or was stopped, and it is not
  started again by itself. Use **Restart the Python language server**.
* **Run ignores my arguments.** They belong to one file: open that file
  and the arrow beside **Run**. A file that was renamed or moved starts
  without options. `$HOME` and `*.py` are passed as typed, because no shell
  is involved; use a shell script, or `bash -c` as the interpreter, when
  you need expansion.
* **A notebook shows "An interactive output (HTML with scripts) is not
  shown".** The notebook view shows saved outputs without running
  anything, so widgets and plots that are drawn by a script are left out.
  Open the notebook in Jupyter to see them.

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
