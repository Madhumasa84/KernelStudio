# Reddit drafts

Read each subreddit's rules on self-promotion first. Several allow it only
in specific threads or at a limited ratio. Post as a person, answer
questions, and don't cross-post the same text everywhere on one day.

## r/kaggle

**Title:** I made an open-source IDE that runs inside a Kaggle notebook cell: terminal, editor, Git, coding agents

Body: use the Kaggle community post (kaggle_post.md), shortened to the
bullet list, the three-line install, and the "what it doesn't do"
paragraph. Link the public tour notebook.

## r/rust

**Title:** A Rust runtime that turns a Jupyter kernel into a small IDE backend (PTYs, flow control over a notebook comm, confined file access)

Body:

> KernelStudio ships a ~7 MB Rust binary inside a manylinux Python wheel.
> The notebook kernel spawns it and relays length-prefixed JSON+binary
> frames over stdin/stdout. A React frontend in the output cell speaks the
> same protocol over the widget comm.
>
> Things that might interest this sub:
> * tokio with 2 workers. All filesystem, git, /proc and SQLite work goes
>   to `spawn_blocking`, so terminals never wait on disk.
> * PTY output: credit-based flow control with a bounded ring, and
>   coalescing of queued chunks, which halved CPU under 4 concurrent
>   floods (numbers and benchmark scripts in docs/PERFORMANCE.md).
> * Path confinement by walking components with `openat` + `O_NOFOLLOW`
>   (rustix), so symlink races can't escape a workspace root.
> * Exactly one `unsafe` block (`setsid` in `pre_exec`).
> * A random-parameter fuzz test over 65 methods, plus cargo-audit and
>   cargo-deny in CI.
>
> Code: [GitHub link]. Critique welcome, especially of the protocol and the
> flow control.

## r/Python

**Title:** kernelstudio: `kernelstudio.launch()` opens a terminal + editor + coding agents inside any Jupyter notebook (anywidget + Rust)

Body: what it is (two sentences), the install snippet, the `Experiment`
API snippet, the provider model (Kaggle, Colab, Jupyter, with capability
gating), and the link. Mention that the core package depends only on
anywidget.

## r/MachineLearning

Only in the weekly self-promotion thread, if the sub has one. Lead with the
ML-workflow angle: CPU-only operation (no GPU quota), experiment tracking,
model and dataset browsers, and export that excludes credentials.
