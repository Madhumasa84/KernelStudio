# Launch materials (drafts)

Drafts for announcing KernelStudio. **Do not post them yet.** They assume
the conditions below. Each one says what must be true before it goes out.

| File | For |
|---|---|
| [github.md](github.md) | Repository description, topics, social preview, pinned issue |
| [kaggle_post.md](kaggle_post.md) | Kaggle community (Discussions → Product Feedback or Getting Started) |
| [x_post.md](x_post.md) | X (Twitter) thread |
| [show_hn.md](show_hn.md) | Hacker News "Show HN" |
| [reddit.md](reddit.md) | r/Kaggle, r/rust, r/Python, r/MachineLearning (each sub's self-promotion rules apply) |
| [demo_script_60s.md](demo_script_60s.md) | 60-second product video |
| [../index.html](../index.html) | GitHub Pages landing page (serve from `/docs`) |
| [../PYPI_README.md](../PYPI_README.md) | PyPI project description |
| [../../CONTRIBUTING.md](../../CONTRIBUTING.md) | Contributor onboarding |

## Before anything is posted

1. The package is on PyPI and `pip install kernelstudio` works.
2. **Kaggle is validated in a live session** (`notebooks/feasibility_kaggle.ipynb`
   report and screenshots committed). Every draft leads with Kaggle. If it
   is not validated, rewrite them around JupyterLab, or wait.
3. Screenshots and video come from real sessions, never mockups. The
   JupyterLab screenshots in `docs/screenshots/jupyterlab/` qualify.
   Kaggle screenshots must come from the validation session.
4. Replace `OWNER` in links with the real repository owner.
5. The project name question in RELEASE_READINESS.md is settled.

## Claims checklist

Allowed, because they are backed by evidence in this repository:
* Rust runtime; real PTY terminals; Claude Code and Codex CLI run in it
  (JupyterLab evidence).
* No browser extension, no local IDE, no extra server or port: the IDE
  talks to the kernel over the notebook's own widget channel.
* Works without a GPU.
* Open source (Apache-2.0).
* Measured numbers from docs/PERFORMANCE.md, with the machine described.

Not allowed:
* "First", "only", "fastest", or comparisons with other products.
* "Works on Kaggle/Colab" before the live validation is recorded.
* "Sandboxed" or "secure by isolation": there is no OS sandbox.
* Anything implying Kaggle, Google, Anthropic or OpenAI endorse it.
