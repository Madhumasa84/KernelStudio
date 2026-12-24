# GitHub repository presentation

**Description (about box, ≤350 chars):**
> Turn your cloud notebook into an AI-powered development machine: a Linux terminal, code editor, Git and coding agents (Claude Code, Codex CLI) inside a notebook cell. Rust runtime, no browser extension, no extra server.

**Website:** the GitHub Pages URL (`https://OWNER.github.io/kernelstudio/`).

**Topics:** `jupyter`, `kaggle`, `google-colab`, `notebook`, `ide`,
`terminal`, `rust`, `anywidget`, `codemirror`, `xterm-js`,
`coding-agents`, `claude-code`, `codex`, `machine-learning`,
`experiment-tracking`

**Social preview image (1280×640):** a crop of
`docs/screenshots/jupyterlab/10b-claude-code.png` with the tagline. Make it
from the real screenshot, not a mockup.

**Repository settings:**
* Enable private vulnerability reporting (SECURITY.md relies on it).
* Protect `main`: CI required, no force pushes.
* Environment `pypi` with required reviewers (docs/RELEASING.md).
* Pages: deploy from branch `main`, folder `/docs`.
* Discussions on, with categories "Platform validation", "Q&A" and "Ideas".

**Pinned issue: "Help validate KernelStudio on Kaggle and Colab"**

> KernelStudio is tested end to end in JupyterLab, but Kaggle and Google
> Colab, the platforms it is built for, need real sessions to validate.
> If you have a few minutes:
>
> 1. Open `notebooks/feasibility_kaggle.ipynb` (or `_colab`) on the platform.
> 2. Run all cells, and try the items in the "check by eye" cell.
> 3. Comment here with the JSON report and a screenshot. Check them for
>    anything private first.
>
> Results, good or bad, go into COMPATIBILITY.md with credit.
