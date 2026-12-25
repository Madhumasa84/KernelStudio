# Kaggle validation

## Source build on a CPU session (2026-12-25)

A wheel built from the source tree (it still says 0.1.0rc2, but it is not
the rc2 release) ran in a private CPU draft in signed-in Windows Chrome
159.0.8154.113. A script drove the browser. **This is not a release-gate
report:** the full quickstart was not completed, no report was exported,
and the probe is still slower than the gate allows. The Kaggle gate stays
FAILED.

The session had Python 3.13.18, 4 CPUs, JupyterLab 4.5.11, ipykernel 6.17.1
without subshells, ipywidgets 8.1.5, basedpyright 1.40.3 and ruff 0.17.8.

| Terminal and link | rc2 on Kaggle | This build on Kaggle |
|---|---|---|
| Probe, 100 round trips, p95 (gate: 500 ms) | 569.4 ms | 562.2 ms |
| Echo of one key typed while idle, median | not measured | 908 ms (8 keys), later 695 ms (12 keys) |
| Result of a command typed while idle, after Enter | 8.81 s | 1.47 s (40 characters) |
| Result of a line sent from the command line | not available | 0.57 s |
| Output printed after 14 quiet seconds | absent until a key was pressed | about 1 s after it was printed |
| Input during a 30 s busy cell | 35.15 s | 27.9 s, after the cell had ended |
| Messages from an idle page in 15 s | not measured | 0 |

* **Kaggle delivers the wake-up:** `woken_pulls` reached 9 in step 8b.
* **What remains is the link.** Python took 0.2 ms of a probe round trip
  (median) and the widget link 536 ms.
* **Language server.** A type error was underlined 2.2 s after the file was
  opened, and listed in Problems beside ruff's. Ctrl+Space completed names
  from another file (2.6 s). Hover (1.1 s), F12 (1.2 s) and Ctrl+click worked,
  and a definition outside the workspace was named and not opened. The server was
  stopped in Processes, started again by the command, and gone after
  `studio.close()`. Its Node.js process took 188 MB after one minute and
  265 MB after six.
* **Replies with backslashes and `$`** arrived intact, and the IDE stayed.
* **Files.** An edit saved with Ctrl+S was on disk (step 9b). Files that a
  notebook cell writes show in the explorer with the next action in the IDE,
  because file changes do not wake the page.
* **Appearance.** Kaggle's page styles reach into the IDE: the icons of the
  activity bar are shifted, and some scrollbars are not needed. The Welcome
  page labels the session limits "0:", "1:". Not fixed in this build; see
  the next section.

Not tried: reloading the page, the ten-minute idle stop, the Settings
switch, run options, Format, the notebook view, and a GPU session.

## Appearance changes after that session (not yet seen on Kaggle)

The session recorded which of the page's rules reached the IDE's buttons:

```css
button { border-radius: 18px; cursor: pointer; font-family: "Google Sans Flex", sans-serif;
  font-style: normal; font-weight: 400; font-size: 14px; line-height: 20px; margin: 4px;
  height: 28px; padding: 0 16px; transition: all 0.3s ease; width: fit-content; }
button:first-child { margin-left: 0; }
```

and a reset for bare elements (`html, body, div, span, … h1, … p, blockquote,
pre, …`) that sets `margin`, `padding` and `border` to 0 and the font to that
of the parent. An activity-bar button measured 36 px wide with 16 px of
padding on each side, and the bar 44 px of content in 43 px.

The source tree now has three changes:

* The IDE's stylesheet rolls a page's rules for bare elements back to the
  browser's defaults inside the IDE: everything on buttons; margins,
  padding and fonts on headings, paragraphs, lists, emphasis and code; the
  markers of lists.
* The output that holds the IDE has no widget margin. It was 4 px wider
  than its box, which gave the scrollbar under the IDE; this showed in
  JupyterLab over the same transport too.
* The Welcome page lists the session limits and persistence notes as
  sentences.

**None of this has been seen on Kaggle.** With the rules above added to a
JupyterLab 4.7.0 page, the earlier build shows the same symptoms (the same
36 px button with 16 px padding, 44 px in 43 px, icons 8 px to the right),
and with the changes no element of the IDE moves or changes its text style,
on the Welcome page, in the editor with the Problems list, and in a
rendered notebook. `e2e/slowlink.mjs` and `e2e/editor.mjs` check this. Of
the reset's selectors only the first were recorded, and the rule that takes
the bullets off lists was not: the check uses the common reset that begins
the same way. Other rules of Kaggle's page, for example its scrollbar
colours, were not recorded and are not covered.

Two later changes apply on Kaggle as well and have not been seen there
either. Scrollbars inside the IDE are narrow and in the IDE's colours. And
the IDE is as tall as what the notebook shows at a time where that is less
than the height asked for: this needs a scrolling box around the notebook
that is shorter than the IDE, as JupyterLab, Notebook 7 and JupyterHub
have. Where a page scrolls as a whole, the height stays as asked.

## Transport changes after the rc2 run

The rc2 run below failed on typing. Kaggle's kernel has no subshell and its
notebook sends one widget update at a time, so each message between the IDE
and the kernel costs a round trip of the widget link. The source tree now
uses that link differently ([protocol](PROTOCOL.md#kaggle-stock-widgets)):

* the reply to a frame carries the output that is ready, and what is typed
  during a round trip goes in one frame;
* the kernel wakes the page when output arrives, so output does not wait
  for a key press or a poll;
* a command line under the terminal takes a whole line locally and sends it
  with Enter.

The section above has the figures from Kaggle. Those below come from
`e2e/slowlink.mjs`: local JupyterLab 4.7.0 over the same stock-widget
transport, with every kernel WebSocket message delayed by 240 ms in each
direction (a 480 ms round trip, the rc2 probe's median). They are a model
of the link, not evidence about Kaggle.

| Measurement | rc2 transport | This source tree |
|---|---|---|
| Echo of a key typed while idle, median | 1,606 ms | 547 ms |
| Output of a 41-character command typed at 80 ms per key, after Enter | 10,894 ms | 745 ms |
| Output of a line sent from the command line, after Enter | not available | 544 ms |
| Output printed after 14 quiet seconds | not shown until a key was pressed | 778 ms after it was printed |
| Messages from an idle page in 10 s | 0 | 0 |

The same suite passes with Kaggle's kernel packages (ipykernel 6.17.1,
ipywidgets 8.1.5) in JupyterLab 4.6.7 on Python 3.10.

What the session of 2026-12-25 says about the open points:

* **Whether this was the cause of the rc2 delays.** The model shows the same
  pattern with the rc2 transport: a typed command took 10.9 s to show its
  result (8.81 s on Kaggle for an idle `echo`), and output stayed hidden
  until the next key. With the new transport both are gone on Kaggle too.
  The rc2 wheel was not run again beside it, so this is strong evidence and
  not a controlled comparison.
* **Whether Kaggle's notebook delivers the wake-up.** It does.
* **Input during a busy cell.** Kaggle's kernel handles nothing else while
  a cell runs, so the gate's busy-cell check cannot pass there as written.
  This was confirmed.

## 0.1.0rc2 hosted quickstart (2026-12-14)

The live quickstart rendered the IDE and passed its automated functional
checks, but it did **not** pass interactive terminal validation. The browser
probe p95 was 569.4 ms; the terminal took 8.81 s to show an idle `echo` result
and 35.15 s for a command sent during a 30-second busy cell. Rapid input also
failed the echo checks. See the [full report](evidence/rc2-windows-chrome/README.md)
and [sanitized JSON](evidence/rc2-windows-chrome/kernelstudio-quickstart-kaggle.json).
Do not treat Kaggle terminal support as production-ready until a later
release-wheel report passes the release gate. Do not use credentials or
sensitive data with the synchronized widget transport.

## CPU retest with 7bdd84e3

**14 passed, 0 failed. GPU BLOCKED.** In Windows Chrome the same private CPU notebook received the wheel via FileUpload. I verified its SHA-256, force-reinstalled without dependencies in the diagnostic kernel, checked the installed JavaScript against the wheel, cleared loaded KernelStudio modules and launched again. This was a live rerun of the launch, probe, feasibility and cleanup logic in individual cells. A fresh kernel run of the entire regenerated notebook remains outstanding.

* The [workspace](evidence/kaggle-adapter/kaggle-render2.png) used standard ipywidgets and scoped JavaScript. The [report](evidence/kaggle-adapter/report.json) confirms browser receipt, 100 binary round trips including a Rust ping, read-only input protection and exit code zero.
* [Bash](evidence/kaggle-adapter/kaggle-pty.png) reported /dev/pts/0. [Rapid typing](evidence/kaggle-adapter/kaggle-persist2.png) left the visible prompt behind while commands proceeded. After `studio.show()`, [the same shell](evidence/kaggle-adapter/kaggle-bash2.png) showed the directory, variable 123 and file creation. Automatic recovery and refresh remain unverified.
* I opened [sample.py](evidence/kaggle-adapter/kaggle-editor2.png) from the explorer and saved an extra zero. Python read back `accuracy=0.940` as a text fixture. The [final screenshot](evidence/kaggle-adapter/kaggle-off2.png) confirms compute stopped. No hosted agent login or GPU use.
* Only use private synthetic inputs. Text and encoded binary data pass through synchronized control values. Never put credentials in this adapter. The previous private dataset holds an older wheel.

## Original failure

**CPU GUI FAILED on c4ad9163.** On 2026-12-13 a private Kaggle CPU draft ran [feasibility_kaggle.ipynb](../notebooks/feasibility_kaggle.ipynb) interactively in signed-in **Windows Chrome 159.0.8154.59**. The [JSON report](evidence/kaggle-cpu-2026-12-13/report.json) records **13 passed, 1 failed, 0 skipped**. The optional agent installation was omitted. The only failed automated check was `frontend_transport`. It prevents use of the IDE.

## Live evidence

* [CPU settings](evidence/kaggle-cpu-2026-12-13/kaggle-settings.png), [private draft](evidence/kaggle-cpu-2026-12-13/kaggle-private.png), [wheel input](evidence/kaggle-cpu-2026-12-13/kaggle-input.png) and [installation](evidence/kaggle-cpu-2026-12-13/kaggle-install.png) identify the test. The digest matched the audited wheel c4ad9163. The runtime used Python 3.13.18, Linux 6.18.55+ x86_64, glibc 2.39, 4 visible cores and a 30 GiB cgroup. Internet connectivity to the package index passed during the checks.
* [Launch error](evidence/kaggle-cpu-2026-12-13/kaggle-launch-error.png) and [filtered browser console](evidence/kaggle-cpu-2026-12-13/kaggle-console.png) show that Kaggle could not load AnyModel. Chrome reported “No version of module anywidget is registered”. Python had ipywidgets 8.1.5 and anywidget 0.9.21. The [independent probe](evidence/kaggle-cpu-2026-12-13/kaggle-probe.png) failed at the same step, before any of the 100 binary replies. The IDE sent zero hello messages. The [refreshed notebook](evidence/kaggle-cpu-2026-12-13/kaggle-refresh.png) retained kernel state but the widget still failed. The JSON field after_refresh was sampled after close and cannot establish reconnect behavior.
* [Standard widgets](evidence/kaggle-cpu-2026-12-13/kaggle-native.png) supported a Button click through Python to a Rust ping and back to a Label. A [binary plot and JavaScript output](evidence/kaggle-cpu-2026-12-13/kaggle-pty.png) rendered. The classic Jupyter notebook kernel global was absent. The failure is specific to loading the third-party widget in this frontend. A Python package upgrade alone has no demonstrated effect. Investigate provider-supported module registration first. Stock ipywidgets could support limited controls, but a full substitute transport has yet to be demonstrated.
* [Feasibility checks](evidence/kaggle-cpu-2026-12-13/kaggle-checks.png) covered file operations, refusal of writes to the input root, Git initialization, a real PTY, experiment logging and exclusion of a synthetic .env file. The [supplementary shell check](evidence/kaggle-cpu-2026-12-13/kaggle-pty.png) exercised pwd, ls -la, whoami, uname -a, Python and Git versions, /dev/pts/0, persistent cwd and an exported variable. Python issued 20 concurrent requests across four workers. No GUI terminal, editor, keyboard, busy-cell, restart or scrollback recovery pass is inferred.
* The [ML rerun](evidence/kaggle-cpu-2026-12-13/kaggle-ml.png) used Studio file and terminal RPCs from the notebook. See [workflow details](WORKFLOW_VALIDATION.md). The [runtime closed](evidence/kaggle-cpu-2026-12-13/kaggle-close.png) with exit code 0. [Kaggle confirmed session off](evidence/kaggle-cpu-2026-12-13/kaggle-stopped.png). The draft and wheel input remain private. No version was published.

## Scope allowed for a trial

Reviewed the [Terms](https://www.kaggle.com/terms), [Acceptable Use Policy](https://www.kaggle.com/aup) (both displayed June 22, 2025 as active), [notebook documentation](https://www.kaggle.com/docs/notebooks) and [community guidelines](https://www.kaggle.com/community-guidelines). The AUP lists activity unrelated to ML data science as resource abuse and bars interference and circumvention. The Terms restrict use to personal, internal, non-commercial purposes subject to the applicable agreement. Notebook docs describe shell commands, pip installs, Internet settings, session limits and a clean session for Save & Run All.

Use only an authorized private ML project. Observe competition rules, data licenses and quotas. Do not present this as general remote development hosting. No blanket permission for third-party coding agents was established; agent validation is excluded from the release gate. Leave the agent list empty and never enter credentials or sensitive data in this transport.

## Validating a release wheel

Use [kaggle_quickstart.ipynb](../notebooks/kaggle_quickstart.ipynb) and follow
[MANUAL_VALIDATION.md](../MANUAL_VALIDATION.md) with the exact x86_64 wheel
downloaded from the draft release. Upload the sanitized
`kernelstudio-quickstart-kaggle.json` to that same draft. The release workflow
rejects reports with failed manual observations, excessive transport latency,
or a different wheel hash.

* The notebook pins the rc2 wheel by SHA-256 (`dist/SHA256SUMS`) and runs the 16 validation steps.
* It writes a sanitized report, `/kaggle/working/kernelstudio-quickstart-kaggle.json`.
* The steps that need a person watching the IDE are marked MANUAL. A run with nobody watching, such as Save & Run All, cannot establish that the IDE works.
* Coding-agent steps are disabled in hosted release validation and are recorded as skipped.

## Historical reproduction: rc1 procedure

The above run used c4ad9163. The rc1 notebook pinned 7bdd84e3 and used standard controls. Do not reuse the earlier input with this pin. For rc2, use the quickstart notebook instead.

1. Sign in on Kaggle itself. Create a private CPU notebook with accelerator **None**. Enable Internet only where permitted. Import [feasibility_kaggle.ipynb](../notebooks/feasibility_kaggle.ipynb). Attach the single x86_64 wheel from dist as a private notebook input. Verify its digest against [the audited sums](evidence/kaggle-adapter/SHA256SUMS). The installer fails closed without a match. Use approved offline dependencies when necessary.
2. Run cells individually. Wait for the actual workspace to connect after `studio = kernelstudio.launch()`. Check the independent binary probe reaches 100/100 and that the main widget passes frontend_transport. Test a second cell that sleeps for six seconds while typing in the terminal. Verify the queued command completes once and output resumes. Test simultaneous file requests, a 3-byte upload/download, editor conflict, terminal state, keyboard focus and refresh followed by relaunch. Follow the [Jupyter checklist](JUPYTER_VALIDATION.md).
3. Download `/kaggle/working/kernelstudio-feasibility-kaggle.json` after the close cell. Keep the screenshot and sanitized console log private. Restart the kernel, relaunch and verify previous processes are gone. Check reopening saved files separately. Save & Run All creates a different session and cannot capture manual widget evidence.
4. Only after CPU works, select a permitted GPU for [the GPU procedure](LIVE_VALIDATION_REPORT.md#gpu-check). Return to CPU afterward.

If rendering fails, record CSP and widget-manager errors, compare a standard ipywidgets slider with the probe, check anywidget support and retry in the provider's supported notebook UI. The adapter needs both ordinary widgets and JavaScript output. Do not route around restrictions.
