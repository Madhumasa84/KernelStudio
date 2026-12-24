# X thread (draft)

**Attach real screen recordings or screenshots from the validated sessions.**

1/
Turn your cloud notebook into an AI-powered development machine.

KernelStudio puts a real Linux terminal, a code editor, Git and coding agents (Claude Code, Codex CLI) inside a notebook cell. Open source, Apache-2.0.

[screenshot: IDE in a notebook]

2/
`pip install kernelstudio`, then `kernelstudio.launch()`.

No browser extension. No local IDE. No extra server or port: a small Rust runtime runs next to the kernel and talks to the UI over the notebook's own widget channel.

3/
The Rust side handles terminals with backpressure (a 30 MB output flood doesn't freeze the page), file access confined to the workspace, process cleanup, and cgroup-aware CPU/RAM/GPU stats.

Starts in ~5 ms and idles at ~5 MB RAM on our test machine. Benchmarks are in the repo.

4/
Agents run natively in their own terminals, with their own sign-in and approval prompts. Run several at once, each on its own git worktree. Nothing is merged or pushed without you.

[screenshot: Claude Code in a KernelStudio terminal]

5/
Works on CPU-only sessions, so it doesn't use GPU quota. Experiment tracking, model and dataset browsers, and workspace export that leaves out your keys.

Built Kaggle-first, with providers for Colab and standard Jupyter.

Code + docs: [GitHub link]
