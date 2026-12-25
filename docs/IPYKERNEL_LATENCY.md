# ipykernel 7.4 and terminal input during a busy cell

**Summary.** ipykernel 7.4.0 decides where a widget's browser messages
run by looking at the request that was active when the widget last sent
something. KernelStudio sends terminal output from a background thread,
which has no request of its own. In that case ipykernel can pick the
running cell's request, and then keystrokes wait until the cell finishes.
KernelStudio 0.1.0rc2 sends from the context of the browser message it is
answering. With that change, busy-cell input p95 is 74–91 ms on
ipykernel 7.4.0.

A second effect of the same rule broke recovery after a kernel restart
made from outside the page. 0.1.0rc2 fixes that as well (see *Restart
recovery* below).

No ipykernel version is pinned or excluded, and nothing changes the
user's environment.

## Symptom

In JupyterLab, with a notebook cell running:

* With ipykernel 7.3.0, a key typed in the IDE terminal echoes in about
  100 ms.
* With ipykernel 7.4.0, the echo sometimes waits until the cell
  finishes. The rc1 audit measured 6,003 ms because its busy cell was
  short. With a 30-second cell, the wait is 30 s.

The stall lasts as long as the cell, so it is not a fixed delay. It
happens in some runs and not others.

## Where messages go in a notebook kernel

JupyterLab's widget manager opens a subshell: a separate execution
thread in the kernel. It sends widget (comm) messages to that subshell,
so they are handled while the main shell runs a cell. That is why
widgets respond during a busy cell at all. JupyterLab 4.7 does this only
when asked to; see *JupyterLab 4.7: no widget subshell by default*.

ipykernel 7.4.0 adds a step. Line numbers below refer to the 7.4.0
wheel.

1. `ipykernel/comm/comm.py:45` `BaseComm.publish_msg` runs every time a
   widget sends something to the browser.
   * It reads `self.kernel.get_parent()` (line 58), the request being
     handled.
   * It records that request's `subshell_id` on the widget
     (`_reply_subshell_id`, line 65).
2. `ipykernel/kernelbase.py:597` `shell_channel_thread_main` receives
   each browser message.
   * For a `comm_msg` or `comm_close`, it asks the widget where to send
     it (`_reply_subshell_for`, line 618; defined at `comm.py:38`).
   * The widget returns the recorded `subshell_id`, which overrides the
     one in the message header.

So a widget's browser messages go to the shell that last sent on the
widget. This lets a widget used from one subshell answer on that
subshell.

## What goes wrong

`get_parent()` reads a context variable. A thread that the user starts
has no value in it, so `_get_shell_context_var` (`kernelbase.py:779`)
falls back to `self._shell_context` (line 789). That is a copy of
whichever shell thread called `set_parent` last (`kernelbase.py:733`,
captured at line 749).

During a busy cell, two kinds of `set_parent` calls happen:

* The main shell calls it once, when the cell starts (`execute_request`,
  no subshell).
* The widget subshell calls it for every keystroke it handles.

KernelStudio's relay thread (`kernelstudio-relay`) sends runtime output,
such as status, terminal output and keystroke echoes, from a background
thread.

* If its first send after the cell starts comes **before** any keystroke
  has been handled, the fallback context is the cell's request. ipykernel
  records "main shell" on the widget.
* From then on, every keystroke goes to the main shell and queues behind
  the cell.
* No keystroke can correct this, because none of them is handled until
  the cell ends. This is why the stall lasts exactly as long as the cell.
* If a keystroke is handled first, the fallback is the widget's subshell
  and nothing goes wrong.

The race depends on whether runtime output reaches the browser between
the cell starting and the first keystroke. That is why the stall is
intermittent.

## Which layer is responsible

| Layer | Finding |
|---|---|
| ipykernel 7.4.0 | **Origin.** The per-widget routing rule plus the fallback for threads without a request. A plain `anywidget` that sends from a background thread stalls the same way; see the reproduction below. |
| Widget transport (anywidget 0.11, jupyterlab_widgets 3.0.17) | Not involved. The browser sends each keystroke at once, on the widget's subshell. The same packages work with 7.3.0. |
| JupyterLab / jupyter_server 2.21 | Not involved. It forwards messages unchanged. |
| KernelStudio relay (Python) | Contributes. It sends from a background thread, a common and legitimate pattern for streaming widgets. That is the pattern ipykernel 7.4 mishandles. |
| Python-to-Rust IPC, runtime | Not involved. Idle latency, and busy latency with 7.3.0, are unchanged with the same runtime. |
| Frontend | Not involved. Keystrokes leave the page at once. Only the kernel-side handling waits. |

## Reproduction without KernelStudio

`e2e/comm_routing_repro.mjs` displays a minimal `anywidget` that echoes
each browser message from its `on_msg` handler. It then measures echo
latency while idle and while a cell sleeps, in three modes:

* **handler**: replies only from the handler.
* **background**: a thread also sends a message every 250 ms, as any
  streaming widget does.
* **background-ctx**: that thread sends from a copy of the context of
  the last browser message, which is KernelStudio's fix.

Echo latency during a busy cell (12-second cell, 20 samples per mode):

| ipykernel | handler | background | background-ctx |
|---|---|---|---|
| 7.3.0 | p95 15 ms, max 21 ms | p95 50 ms, max 56 ms | p95 50 ms, max 51 ms |
| 7.4.0 | p95 15 ms, max 16 ms | **p50 8,036 ms, p95 10,690 ms, max 10,988 ms** | p95 50 ms, max 51 ms |

An earlier run with an 8-second cell gave the same pattern: background
p50 5,472 ms and p95 6,960 ms on 7.4.0, under 60 ms otherwise. Raw
results: `evidence/rc2-2026-12-14/latency/repro/`.

## The fix in KernelStudio

The fix is in `python/kernelstudio/_widget.py`:

* `Relay._on_frontend` keeps `contextvars.copy_context()` of the browser
  message it is handling.
* `Relay._send_batch` sends inside a copy of that context.

ipykernel then records the widget's own subshell, wherever the send
happens. Older kernels and kernels without subshells ignore the context.
No ipykernel internals are touched, and the fix does not depend on the
ipykernel version.

`python/tests/test_relay.py::test_pump_sends_in_the_context_of_the_latest_browser_message`
simulates a parent request per kernel thread with a `ContextVar`. It
fails on rc1 and passes on rc2.

## Measurements

All runs used JupyterLab 4.6.7, jupyter_server 2.21, anywidget 0.11.0 and
jupyterlab_widgets 3.0.17, in headless Chromium. The host was the one
described in [BENCHMARKS.md](BENCHMARKS.md): Intel Core i5-1335U, 12
logical CPUs, 5.8 GiB RAM, Linux x86_64 under WSL2.

Each run took 40 samples idle and 40 during a 30-second cell
(`e2e/responsiveness.mjs`, `N=40 BUSY_S=30`). Values are milliseconds,
shown as p50 / p95 / p99 / max.

| ipykernel | KernelStudio | Run | Idle | Busy cell |
|---|---|---|---|---|
| 7.4.0 | rc1 | 1 | 74 / 106 / 370 / 370 | **30,770** (stalled for the whole cell; test stopped) |
| 7.4.0 | rc1 | 2 | 70 / 102 / 127 / 127 | **29,803** (stalled for the whole cell; test stopped) |
| 7.4.0 | rc1 | 3 | 64 / 77 / 103 / 103 | 62 / 81 / 289 / 289 |
| 7.4.0 | fix | 1 | 62 / 77 / 116 / 116 | 62 / 78 / 84 / 84 |
| 7.4.0 | fix | 2 | 63 / 87 / 100 / 100 | 61 / 81 / 86 / 86 |
| 7.4.0 | fix | 3 | 67 / 94 / 122 / 122 | 63 / 91 / 111 / 111 |
| 7.3.0 | rc1 | 2 | 79 / 111 / 115 / 115 | 70 / 117 / 119 / 119 |
| 7.3.0 | rc1 | 3 | 76 / 119 / 125 / 125 | 72 / 101 / 105 / 105 |
| 7.3.0 | rc1 | 5 | 64 / 82 / 122 / 122 | 62 / 92 / 116 / 116 |
| 7.3.0 | rc1 | 6 | 71 / 96 / 101 / 101 | 69 / 92 / 98 / 98 |
| 7.3.0 | fix | 1 | 85 / 130 / 206 / 206 | 71 / 126 / 128 / 128 |
| 7.3.0 | fix | 2 | 88 / 109 / 129 / 129 | 72 / 108 / 116 / 116 |
| 7.3.0 | fix | 4 | 66 / 89 / 103 / 103 | 60 / 94 / 164 / 164 |
| 7.3.0 | fix | 5 | 62 / 73 / 74 / 74 | 63 / 71 / 74 / 74 |
| 7.3.0 | fix | 6 | 63 / 77 / 78 / 78 | 66 / 84 / 105 / 105 |

Notes on these runs:

* "fix" means the source tree with the change applied; its version
  string still read rc1.
* The final rc2 wheel was measured separately; see *Final rc2 wheel*
  below.
* Missing 7.3.0 run numbers did not start: the first kernel start after
  reinstalling ipykernel exceeded the harness timeout.
* Run 3 of 7.3.0 with the fix is left out of the table: busy p95 610 ms,
  max 2,444 ms. It overlapped a CPU-heavy dependency audit on the same
  machine, and three quiet reruns (4 to 6) did not repeat it.

Raw per-run JSON: `evidence/rc2-2026-12-14/latency/`.

### Installed rc2 wheel

These runs used the installed rc2 wheels: three runs per version with the
first build, and a final run with the release build, which differs only
in one help sentence.

| ipykernel | Run | Idle | Busy cell |
|---|---|---|---|
| 7.3.0 | 1 | 66 / 83 / 94 / 94 | 61 / 78 / 82 / 82 |
| 7.3.0 | 2 | 63 / 81 / 90 / 90 | 61 / 71 / 84 / 84 |
| 7.3.0 | 3 | 63 / 70 / 86 / 86 | 61 / 73 / 81 / 81 |
| 7.3.0 | final | 65 / 75 / 82 / 82 | 61 / 81 / 89 / 89 |
| 7.4.0 | 1 | 65 / 79 / 80 / 80 | 60 / 74 / 79 / 79 |
| 7.4.0 | 2 | 64 / 75 / 82 / 82 | 64 / 76 / 89 / 89 |
| 7.4.0 | 3 | 63 / 83 / 86 / 86 | 60 / 77 / 80 / 80 |
| 7.4.0 | final | 62 / 76 / 77 / 77 | 64 / 89 / 93 / 93 |

Before and after, busy cell with ipykernel 7.4.0:

* rc1: in 2 of 3 runs, input waited for the whole 30-second cell.
* rc2: p95 74–89 ms, with the slowest keystroke of all runs at 93 ms.

Raw results: `evidence/rc2-2026-12-14/latency/suite/` and `final/`.

## Targets and regression test

`e2e/responsiveness.mjs` fails when any of these holds:

* idle p95 > 200 ms;
* busy-cell p95 > 500 ms;
* any single keystroke > 2,000 ms;
* a keystroke is lost.

Each limit can be changed through an environment variable. The test
measures latency, not only eventual delivery: with rc1 on 7.4.0 it fails
on the first busy-cell keystroke. CI cannot run it, because it needs a
browser and a notebook server. Run it locally with each ipykernel version
before a release (`docs/DEVELOPMENT.md`).

## Restart recovery: the same rule, a second symptom

The recorded subshell id is never checked against the kernel's
subshells. After a restart made from outside the page (another tab, or
the server's REST API), JupyterLab keeps using its old widget subshell
id, which the new kernel does not have. Every widget message from that
page is then refused with `UnknownSubshellError`. A plain ipywidgets
slider breaks the same way:

* with 7.3.0, no update reached the kernel after the restart;
* with 7.4.0, one of three updates did, then none.

The rc1 retest recorded both results
(`evidence/rc1-retest-2026-12-14/restart-controls.jsonl`). It is an
upstream limitation, and KernelStudio does not work around it.

The KernelStudio IDE detects those refusals and shows:
*"Notebook kernel restarted. Reload the page and relaunch KernelStudio."*

On 7.4.0, rc1 could not be recovered even that way if the user had
relaunched **before** reloading:

1. The relaunch displays the IDE in the new kernel. Its first browser
   message (hello) still arrives: a new widget has recorded the main
   shell, so the message goes there.
2. KernelStudio answers from that message's context, so ipykernel
   records the page's dead subshell on the widget.
3. After a reload, the page has a new, valid subshell. But relaunching
   displays the same widget again, and its recorded route still points
   at the dead subshell. The reloaded page could not reach it.

rc2's `Studio.show()` sends one state update (`send_state("height")`)
when it displays an existing widget again. The update is sent from the
launching cell's request, which points the route back at the main shell,
as for a widget that has just opened. The first browser message then
moves it to the page's subshell as usual. `e2e/restart.mjs` covers this
path:

1. Restart from the Kernel menu.
2. Restart through the REST API.
3. Relaunch without reloading: the IDE must work or say that the kernel
   restarted.
4. Reload, relaunch: the IDE must work, with exactly one runtime.

Restarting from JupyterLab's Kernel menu needs no reload.

## JupyterLab 4.7: no widget subshell by default

Everything above assumes that the page sends widget messages to a
subshell. JupyterLab 4.4 to 4.6 did that for every widget. JupyterLab
4.7.0 changed the default of *Settings → Kernels → Kernel Comms over
subshells* from *One subshell per comm-target* to *Disabled*
([jupyterlab#20819](https://github.com/jupyterlab/jupyterlab/pull/20819)).
The reason was widgets whose handlers are not safe to run beside a cell
([jupyterlab#19719](https://github.com/jupyterlab/jupyterlab/issues/19719)).
With the new default, a widget's messages go to the main shell and wait
for the running cell, whatever the ipykernel version.

The rc2 wheel in JupyterLab 4.7.0 with ipykernel 7.4.0 (`N=20 BUSY_S=20`,
milliseconds, p50 / p95 / max):

| *Kernel Comms over subshells* | Idle | Busy cell |
|---|---|---|
| *Disabled* (the 4.7 default) | 63 / 81 / 86 | **19,996** (stalled for the whole cell; test stopped) |
| *One subshell per comm-target* (the 4.6 default) | 63 / 76 / 87 | 65 / 71 / 75 |

The IDE's handler in the kernel only moves messages between the browser
and the runtime, and it has always run beside cells. So the IDE asks
JupyterLab for a subshell for its own comm
(`frontend/src/lib/subshell.ts`):

* The widget tells the frontend its comm id (`IDEWidget.comm_id`).
* Before a view mounts, the frontend looks that comm up in JupyterLab's
  widget manager. If the comm's `commsOverSubshells` is `disabled` and
  the kernel supports subshells, the frontend sets it to `perComm` and
  waits, for at most one second, until the kernel has opened the
  subshell.
* Only then does the view say hello. With ipykernel 7.4, the first reply
  therefore already records the subshell (see *Where messages go in a
  notebook kernel*). If the kernel needs longer than that second, the view
  starts on the main shell and says hello again through the subshell once
  it is open.

Nothing else changes. The user's setting and every other widget stay as
they are. With any other value of the setting, the IDE uses the subshell
that JupyterLab gives it. Hosts and kernels without this API (Colab,
Kaggle, JupyterLab before 4.4, ipykernel before 7) behave as before.

With the fix, in JupyterLab 4.7.0 with its default settings
(`N=40 BUSY_S=30`, same host and units as *Measurements*, p50 / p95 /
p99 / max):

| ipykernel | Run | Idle | Busy cell |
|---|---|---|---|
| 7.4.0 | 1 | 63 / 74 / 78 / 78 | 62 / 72 / 75 / 75 |
| 7.4.0 | 2 | 62 / 78 / 88 / 88 | 60 / 71 / 85 / 85 |
| 7.4.0 | 3 | 67 / 78 / 82 / 82 | 65 / 82 / 104 / 104 |
| 7.3.0 | 1 | 71 / 87 / 114 / 114 | 63 / 86 / 97 / 97 |
| 7.3.0 | 2 | 62 / 77 / 80 / 80 | 62 / 75 / 78 / 78 |
| 7.3.0 | 3 | 65 / 73 / 85 / 85 | 61 / 75 / 84 / 84 |

A relaunch after a restart made from outside the page works here without
a reload: the new widget gets a new subshell of its own, where
JupyterLab 4.6 kept addressing the old kernel's shared one
(`e2e/restart.mjs`).

## Hosted platforms

These measurements do not cover Kaggle or Google Colab. Their kernels,
ipykernel versions and widget transports differ. Kaggle uses ipywidgets
controls, and Colab has its own widget manager, so whether this race can
occur there is unknown. Step 8 of the quickstart notebooks measures
busy-cell input on each platform (`MANUAL_VALIDATION.md`).

## Upstream report (draft, not filed)

Filing is for the maintainer to decide.

> **ipykernel 7.4: comm messages from the browser wait for a busy cell
> when the widget last sent from a background thread.**
> `BaseComm.publish_msg` records `get_parent()["header"]["subshell_id"]`
> as the comm's reply subshell. In a thread without a parent context,
> `get_parent()` falls back to `_shell_context`, the last `set_parent`
> of any shell. During a busy cell that is often the cell's
> `execute_request`. Browser messages for the widget are then routed to
> the main shell and wait for the cell. A minimal anywidget repro shows
> echo p50 5.5 s and p95 7.0 s during an 8 s cell with 7.4.0, against
> p95 under 60 ms with 7.3.0 (repro script attached). Separately, the
> recorded id is not checked, so after an external restart a comm can
> stay bound to a subshell the kernel no longer has. Possible fixes:
> record no route when the send has no parent context of its own, and
> ignore a recorded subshell that the kernel does not know.
