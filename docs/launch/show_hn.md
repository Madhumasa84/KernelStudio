# Show HN (draft)

**Title:** Show HN: KernelStudio – a terminal, editor and coding agents inside a notebook cell

**URL:** the GitHub repository

**Text:**

KernelStudio is an IDE that runs inside a Jupyter output cell: real PTY
terminals, a CodeMirror editor, a file explorer, Git, a process and
resource monitor, and CLI coding agents (Claude Code, Codex CLI, Gemini CLI,
Aider, OpenCode). It's aimed at hosted notebooks like Kaggle and Colab,
where you get a Linux machine with a GPU but only a notebook UI.

How it works: `kernelstudio.launch()` starts a small Rust binary (shipped
in the wheel) as a child of the kernel. The kernel relays length-prefixed
JSON+binary frames between the binary's stdin/stdout and an anywidget
frontend over the notebook's existing comm channel. So there's no extra
port, server or browser extension, and it works wherever widgets work.
Python is still needed because the kernel is the only thing the browser
can talk to.

Some details that took the most work:

* Terminal flow control over a channel that wasn't designed for it:
  credit-based acks from the browser, a 2 MiB ring per terminal, and
  "resync" to the newest scrollback when a program outruns the browser.
  A 30 MB flood renders in ~5 s with the page staying responsive, and four
  flooding terminals don't starve a fifth interactive one.
* Typing latency: stock jupyter_server doesn't set TCP_NODELAY on kernel
  websockets, which adds ~40 ms per keystroke through Nagle and delayed
  ACK. We measured it and document a server-side fix for self-hosted
  Jupyter.
* File access is confined to workspace roots by resolving paths one
  component at a time with openat and O_NOFOLLOW. Writes are
  revision-checked and atomic, so an agent editing a file you have
  open produces a conflict instead of a silent overwrite.

Honest status: release candidate. It's validated end to end in JupyterLab
(28 browser-driven checks, including Claude Code and Codex). Live
validation on Kaggle and Colab is the next step, and there are feasibility
notebooks if you want to help. There's no OS sandbox: terminals and agents
run with the notebook's permissions, like any terminal would.

Happy to answer questions about the transport, the flow control, or why
not just use JupyterLab's terminal (short answer: most hosted notebooks
don't expose it).
