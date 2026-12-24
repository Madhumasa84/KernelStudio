# Compatibility

KernelStudio uses one Rust runtime and one frontend everywhere. Provider settings and notebook transports vary.
A platform is listed as validated only after a recorded live session.

## Validation status

Use the [five-environment matrix](docs/COMPATIBILITY.md) for feature results and the [audit report](docs/LIVE_VALIDATION_REPORT.md) for exact builds.

**0.1.0rc2** was tested only locally: JupyterLab 4.6.7 on Linux x86_64, with ipykernel 7.3.0 and 7.4.0 (versions and results in the [matrix](docs/COMPATIBILITY.md)). It has not been run on Kaggle or Colab yet. The Kaggle and Colab results below are for rc1. To validate rc2 there, follow [MANUAL_VALIDATION.md](MANUAL_VALIDATION.md). Full interactive validation is limited to Linux x86_64 JupyterLab 4.6.7. First screens were checked for Claude Code and Codex. Both authentication flows and project assignments remain blocked.

[Kaggle](docs/KAGGLE_VALIDATION.md) loaded the IDE on CPU with experimental stock widgets. Rapid terminal input lagged. [Colab](docs/COLAB_VALIDATION.md) loaded the reduced workspace on CPU after a relay correction. Both trials used Windows Chrome against Linux hosts. Provider detection and design details below do not establish live support. Jupyter Notebook 7, Classic, VS Code and JupyterHub are untested. ARM64 jobs exist in CI but no ARM64 wheel or hardware run was verified. Native macOS and Windows are unsupported.

## Provider details

Each provider reports its capabilities at runtime:

```bash
python -m kernelstudio capabilities --provider kaggle
python -m kernelstudio doctor
```

### Kaggle (`KaggleProvider`)

| | |
|---|---|
| Detection | `KAGGLE_KERNEL_RUN_TYPE` or `KAGGLE_URL_BASE` set, or `/kaggle/working` exists |
| Roots | `/kaggle/working` (writable, primary), `/kaggle/input` (read-only datasets), `/kaggle/temp` when present |
| Data directory | `/kaggle/working/.kernelstudio` |
| Transport | Standard ipywidgets and JavaScript output. Binary payloads use base64. Keep credentials out of synchronized state |
| Terminal and agents | Enabled by design. Confirm that the ML task and external processing comply with provider and competition rules before use. Terminal text passes through two hidden ipywidgets controls, which Kaggle may save with the notebook. So sign agents in only in ways that type no secret into the terminal: an API key from Kaggle Secrets, or Codex's device code |
| Resources | cgroup CPU and memory limits; GPU via `nvidia-smi` when a GPU accelerator is on. No accelerator is required for editing |
| Session limits | Kaggle documents a 12-hour maximum per session and an inactivity timeout; GPU/TPU have weekly quotas. When the session ends, everything stops |
| Persistence | `/kaggle/working` is kept as notebook output only when you save a version (size-limited). Use workspace export, a Git remote, Kaggle datasets or the Hugging Face Hub |
| Restrictions | Internet can be switched off in notebook settings. Agent installs, cloning, pushing and downloads then fail with a clear error. Competition rules may forbid internet or external data. KernelStudio does not work around either |

### Google Colab (`ColabProvider`)

| | |
|---|---|
| Detection | `google.colab` loaded or importable, or Colab's runtime environment variables |
| Roots | `/content` (writable), plus Google Drive's MyDrive when you mounted it yourself |
| Data directory | `/content/.kernelstudio` |
| Transport | Jupyter comm through anywidget with Colab's custom widget manager, enabled via `google.colab.output.enable_custom_widget_manager()`. The browser fetches queued replies inside widget callbacks |
| Terminal and agents | **Disabled by default (reduced mode).** Colab's FAQ restricts remote shells and similar activities on free-of-charge runtimes. Read conservatively, an interactive terminal in the browser falls under that. Only with permission and a positive compute-unit balance, opt in with `kernelstudio.launch(colab_paid_runtime=True)`. Reduced mode is intended for notebook editing and data views. Terminal-backed actions are unavailable |
| Persistence | `/content` is deleted when the runtime is recycled. `kernelstudio.colab_mount_drive()` opens Colab's own consent dialog. KernelStudio never mounts Drive by itself |
| Session limits | Colab documents up to 12 hours on the free tier and reclaims idle runtimes. KernelStudio does not keep sessions alive artificially |

### Standard Jupyter (`JupyterProvider`)

| | |
|---|---|
| Detection | Fallback when no other provider matches |
| Roots | The kernel's working directory |
| Data directory | `<root>/.kernelstudio` (override with `KERNELSTUDIO_DATA_DIR`) |
| Transport | Jupyter comm through anywidget (reference implementation) |
| Terminal and agents | Enabled |
| Persistence | Files live on the server's disk |

## Known incompatibilities (all platforms)

* **Busy cells** may delay widget input on some platforms.
  * In JupyterLab with ipykernel 7.4.0, rc1 could hold terminal input
    until the running cell finished. rc2 fixes this: busy-cell p95 is
    under 200 ms with both 7.3.0 and 7.4.0 ([details](docs/IPYKERNEL_LATENCY.md)).
  * Kaggle and Colab have not been measured with rc2. Some providers
    queue actions, and the provider warning describes a possible delay.
* **Keystroke latency** depends on the notebook server and system load. See [measurements](docs/BENCHMARKS.md).
* **One active view per session.** If the output cell is shown in two tabs,
  only one is live. The other shows "Use it here".
* **Kernel restart** stops the runtime and everything it started, as with
  any kernel process.
  * After a restart from JupyterLab's Kernel menu, run the launch cell
    again.
  * After a restart from outside the page (another tab, the server's REST
    API), JupyterLab cannot reconnect existing widgets: reload the page,
    then run the launch cell. The IDE shows *"Notebook kernel restarted.
    Reload the page and relaunch KernelStudio."* when this happens.

## Requirements

* Linux x86_64 with glibc ≥ 2.17 (manylinux2014). No compiler is
  needed: the wheel contains the prebuilt runtime.
* Python 3.9 or newer. `anywidget` (and through it ipywidgets) is installed
  with the package.
* The optional extras (`hub`, `kaggle`, `data`, `all`) need Python 3.11
  or newer. On older kernels they install nothing, because the dependency
  releases that still support Python 3.9 and 3.10 have unfixed security
  advisories ([audit](docs/SECURITY_AUDIT.md)).
* `git` for the Git panel. Its absence
  is reported clearly.
* Node.js/npm only to install agents that are distributed through npm.

## Validating a platform

1. Open the platform's feasibility notebook (`notebooks/feasibility_*.ipynb`)
   in a real session and run cells individually with the matching wheel attached.
2. The notebook prints a JSON report covering detection, transport,
   terminal, agents, files, resources, persistence and cleanup.
3. Retain sanitized reports and screenshots privately for review. Update the provider's
   `validation` (status and evidence) in
   `python/kernelstudio/providers/<name>.py` and this file. Without
   evidence, the status stays "not validated".
