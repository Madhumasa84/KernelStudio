# Agent sandbox

A tiny Python project for trying coding agents (Claude Code, Codex CLI,
Gemini CLI, OpenCode, Aider) from the **Agents** panel.

Tips:

* Initialise Git first (`git init && git add -A && git commit -m init`) so
  every agent change shows up as a reviewable diff.
* Launch each agent **in a new worktree** to let several agents work on
  separate branches at once. KernelStudio never merges their work for you:
  review the diffs and merge the branches yourself.
* Agents keep their own permission prompts; KernelStudio does not bypass
  them.

Try asking an agent: *"Add a `farewell(name)` function with tests."*

```bash
python -m pytest -q
```
