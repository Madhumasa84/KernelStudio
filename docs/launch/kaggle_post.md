# Kaggle community post (draft)

**Post only after `notebooks/feasibility_kaggle.ipynb` has passed in a live
Kaggle session, and attach a screenshot from that session.**

**Title:** KernelStudio: a terminal, editor and coding agents inside your Kaggle notebook (open source)

Hi everyone,

I've been building **KernelStudio**, an open-source IDE that runs inside a
notebook output cell. In a Kaggle notebook you get:

* a real Linux terminal (`htop`, `vim`, `git`, `pip`, all in the notebook's
  container);
* a code editor with tabs, diffs and run-file;
* a file explorer for `/kaggle/working` and your attached datasets
  (read-only, as Kaggle mounts them);
* a resource panel showing the CPU, RAM and GPU your session actually has;
* simple experiment tracking (`Experiment("name").log({...})`);
* optionally, coding agents like Claude Code or Codex CLI, with your own
  account.

```python
!pip install kernelstudio
import kernelstudio
kernelstudio.launch()
```

It needs no GPU: everything above works on CPU sessions, so it doesn't use
your GPU quota. It also needs no browser extension or extra server. A small
Rust process runs next to the kernel, and the UI talks to it through the
notebook's normal widget channel.

What it doesn't do: it does not keep sessions alive or work around Kaggle's
limits. When the session ends, everything stops, as with any notebook. To
keep your work, use Save Version (files in `/kaggle/working`), push to
GitHub from the Git panel, or export a zip with
`studio.export("workspace.zip")`. The export leaves out API keys and agent
sign-ins.

Competition note: if a competition disables internet, installing agents or
packages won't work, and the IDE says so. Follow each competition's rules
on external tools and data.

A ready-made tour notebook: [link to the public Kaggle notebook]. Code,
docs and the security model: [GitHub link]. Feedback and bug reports are
very welcome, especially "this broke on my notebook".
