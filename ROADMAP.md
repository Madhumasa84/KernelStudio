# Roadmap

Priorities are set by what users can rely on. Validation comes before
features.

## Before 0.1.0 (blocking the first stable release)

* **Live validation on Kaggle.** Run `notebooks/feasibility_kaggle.ipynb`
  and the demo notebook in real Kaggle sessions (CPU and GPU), and record
  the evidence. Resolve the [missing anywidget registration](docs/KAGGLE_VALIDATION.md)
  before spending GPU quota.
* **Live validation on Google Colab** in reduced mode (free runtime) and
  full mode only with permission and a positive compute-unit balance.
* **aarch64** wheel tested in a real notebook.
* Decide the project name (another "Kernel Studio" exists, see
  RELEASE_READINESS.md) and set the repository URLs.

## Next

* **Optional OS sandboxing** for agents and terminals (for example
  bubblewrap or Landlock where the platform allows them). Today they run
  with the notebook's own permissions (SECURITY.md).
* Validation in VS Code notebooks, and on a JupyterHub that starts servers in
  containers behind single sign-on. Jupyter Notebook 7 and a local JupyterHub
  pass the browser suites (docs/COMPATIBILITY.md).
* Faster `fs.list` for directories with 100k+ entries (stream entries
  instead of reading and sorting all of them).
* Bit-for-bit reproducible wheels.

## Later, if users want it

* Terminal sharing between two views of the same session (today one view
  is live at a time).
* More dataset formats (Arrow IPC, HDF5) through optional adapters.
* Debugger integration (debugpy) for Python files.
* More from language servers. Python has completion, problems, hover and go
  to definition; rename and find references are not there. Rust is left out
  on purpose: rust-analyzer runs a project's build scripts and macros when a
  file is opened, so it would first need a question to the user.

## Not planned

* Features that conflict with platform policies: keep-alive tricks,
  bypassing quotas or interface restrictions, free-tier workarounds on
  Colab.
* A hosted backend, accounts or telemetry.
* macOS or Windows runtimes. Notebook kernels on these platforms are rare,
  and the runtime depends on Linux interfaces.
