# Development

## Layout

| Path | What |
|---|---|
| `crates/ks-protocol` | Frame codec and message types shared by the runtime and its tests |
| `crates/ks-runtime` | The `kernelstudio-runtime` binary: terminals, files (`fs/`), Git, processes, resources, jobs, agents, experiments, workspace export |
| `python/kernelstudio` | Kernel-side package: providers, runtime process management, widget relay, `Experiment`, adapters (`adapters/`) for Hugging Face, Kaggle and data previews |
| `frontend` | React + TypeScript UI, built by Vite into `python/kernelstudio/static/` |
| `e2e` | Browser end-to-end test in real JupyterLab (Playwright, system Chromium) |
| `bench` | Benchmarks behind docs/PERFORMANCE.md |
| `notebooks` | Feasibility and demo notebooks |
| `scripts` | Install smoke test, SBOM, license file, size budgets, e2e workspace |

## Prerequisites

* Rust: the toolchain is pinned in `rust-toolchain.toml` (rustup installs it
  automatically). The minimum supported version is 1.91, the highest any
  locked dependency requires (checked with `cargo +1.91 check`).
* Node.js 20+ and pnpm 10 (frontend).
* Python 3.9+ with `pip install -e ".[dev]"` dependencies: pytest,
  jupyterlab, pip-audit.
* Linux. The runtime does not build on macOS or Windows.

## Build and run from source

```bash
cargo build --release                      # target/release/kernelstudio-runtime
(cd frontend && pnpm install && pnpm run build)   # python/kernelstudio/static/
pip install -e .                           # or: maturin develop --release
```

With an editable install, point the package at your build:

```bash
export KERNELSTUDIO_RUNTIME=$PWD/target/release/kernelstudio-runtime
```

`pnpm run dev` rebuilds the frontend on change. Reload the notebook page and
run `kernelstudio.launch()` again to pick it up.

A full wheel, as CI builds it:

```bash
maturin build --release --locked -o dist        # bundles the binary, Python and static/
```

## Tests

```bash
cargo test --workspace                     # protocol, runtime unit + integration tests
cargo test -p ks-runtime --test fuzz       # random hostile parameters (KS_FUZZ_SEED, KS_FUZZ_ITERS)
cargo clippy --workspace --all-targets -- -D warnings
cargo fmt --all --check
python -m pytest python/tests              # uses target/{debug,release} when present
(cd frontend && pnpm run typecheck && pnpm test)
```

Tests of the installed wheel instead of the source tree:

```bash
KERNELSTUDIO_TEST_INSTALLED=1 python -m pytest python/tests
python scripts/install_smoke.py            # what CI runs in compiler-free containers
```

### Browser end-to-end tests

The suites in `e2e/` drive the IDE in a real JupyterLab through headless
Chromium. `scripts/e2e-run.sh` runs them: for each suite it prepares a fresh
workspace, starts JupyterLab on 127.0.0.1, runs the suite and stops the
server again.

```bash
python -m pip install dist/kernelstudio-*.whl jupyterlab     # into a virtual environment
(cd e2e && pnpm install --frozen-lockfile && pnpm exec playwright-core install chromium)
scripts/e2e-run.sh                         # jupyter, restart, responsiveness, dark, repository, slowlink, idle
scripts/e2e-run.sh jupyter                 # or only the suites you name
```

* `PYTHON` selects the environment (default `python3`), `E2E_PORT` the port
  (default 8899) and `CHROMIUM` another browser binary.
* `E2E_DIR` must be a fresh work folder. Each suite leaves its server log, test log,
  screenshots and results in `E2E_DIR/SUITE`.
* `E2E_HOST` selects the notebook application: `lab` (JupyterLab, the
  default), `notebook` (Jupyter Notebook 7: install `notebook` as well) or
  `hub` (JupyterLab behind a JupyterHub with one local user).
  * A hub needs `jupyterhub` in the environment and its proxy:
    `npm install -g configurable-http-proxy`, or the proxy's path in
    `CONFIGURABLE_HTTP_PROXY`. It also uses the two ports after `E2E_PORT`.
  * The hub's settings are in `scripts/e2e-hub-config.py`. It listens on
    127.0.0.1, and its one user signs in with the fixture's token.
  * What differs between the three is in `e2e/host.mjs`.
* Other variables go to the suites, for example `N=40 BUSY_S=30` for
  `responsiveness`.

A suite that fails is run once more from scratch, and its first attempt is
kept in `E2E_DIR/SUITE.attempt1`. Two start-up problems outside this project
fail a run now and then:

* with ipykernel 7.3.0, a new kernel sometimes never reports a status, and
  JupyterLab shows it as "Unknown";
* anywidget 0.11 gives a widget two seconds to initialize. If the page stalls
  for longer at that moment, the widget receives no messages until the page
  is reloaded (see TROUBLESHOOTING.md).

A defect fails both attempts. A pass on the second attempt is printed as
`needed a second attempt: SUITE`, and CI marks the run with a warning, so
read the first attempt's log before trusting it.

CI runs the same script with the wheel it built (`browser-tests` in
`.github/workflows/ci.yml`), once for each pinned JupyterLab and ipykernel
pair, once in Notebook 7 and once behind JupyterHub. Every Monday, and when the workflow is started by hand, it installs
the newest release of both instead, so an upstream change that breaks the
IDE fails there first. CI uses wider latency limits than the defaults,
because shared runners are slower; the figures in `docs/` come from local
runs with the defaults.

To run one suite by hand against your own server:

```bash
scripts/e2e-workspace.sh /tmp/ks-e2e       # prints the JupyterLab command and token
# start JupyterLab as printed, in an environment with the wheel installed, then:
(cd e2e && JUPYTER_TOKEN=... E2E_LAUNCH_AGENTS=1 OUT=out node jupyter.mjs)
```

`jupyter.mjs` checks 28 behaviors, writes screenshots to `OUT`, and prints a
JSON summary. Run `e2e-workspace.sh` again before each run: it resets the
workspace. `E2E_LAUNCH_AGENTS=1` also launches the two supported test agents if
installed. They run with empty configuration directories and receive no
prompts. Without it, `jupyter.mjs` checks 26 behaviors; the runner and CI
leave it unset.

`e2e/dark.mjs` checks that the IDE follows JupyterLab's dark theme. Prepare
the workspace with `scripts/e2e-workspace.sh DIR dark`, start JupyterLab the
same way, and run `node dark.mjs`.

`e2e/interactive.mjs` runs 12 interactive checks: terminal input, split and
resize, autosave, MuJoCo, media, a busy cell, refresh and restart. Before
starting JupyterLab, copy `e2e/pendulum.py` and a `loss.png` (written by
`e2e/workflow.py` to `outputs/loss.png`) into the workspace's notebook root.
Then run `JUPYTER_URL=http://127.0.0.1:PORT node interactive.mjs`.

The same workspace and server serve more tests. Prepare a fresh workspace
for each.

* **`e2e/responsiveness.mjs`** measures terminal keystroke latency in the
  browser.
  * It takes `N` samples while idle, then while a notebook cell sleeps for
    `BUSY_S` seconds.
  * It prints p50/p95/p99/max and the kernel versions.
  * It fails when idle p95 > `IDLE_P95_MS` (200), busy p95 > `BUSY_P95_MS`
    (500) or any sample > `MAX_MS` (2000), or when a keystroke is lost.

  For example: `N=40 BUSY_S=30 node responsiveness.mjs`. Run it with each
  ipykernel version you support, and with JupyterLab 4.7 or later as well
  as 4.6. ipykernel 7.4 and JupyterLab 4.7 each once held input until the
  cell finished (docs/IPYKERNEL_LATENCY.md).
* **`e2e/restart.mjs`** restarts the kernel from JupyterLab's Kernel menu,
  then through the server's REST API.
  * After the REST restart, the old view must stop claiming a connection.
  * A relaunch without reloading must either work or say that the kernel
    restarted.
  * Reload and relaunch must give a working terminal.
* **`e2e/slowlink.mjs`** types in the IDE over the stock-widget transport
  that Kaggle needs, with every kernel WebSocket message delayed by
  `LINK_DELAY_MS` (240) in each direction.
  * It measures the echo of single keys, a quickly typed command, a line
    sent from the command line and output that arrives after a quiet time,
    and checks that an idle page sends nothing.
  * The limits are multiples of the round trip. `REPORT_ONLY=1` prints the
    figures without applying them, for example to compare another build.
  * It is a local model of the link, not evidence about Kaggle.
* **`e2e/idle.mjs`** checks that an idle IDE leaves its kernel idle, so a
  Jupyter server or JupyterHub that culls idle kernels still can.
  * It reads the page's kernel connection and the kernel's `last_activity`
    from the server: resource samples must arrive while the page is on
    screen, and stop when it is hidden or closed.
  * The launch cell shortens the 120 s after which a silent page is given
    up on, to keep the run near a minute.
* **`e2e/kaggle_mount.mjs`** tests the browser side of that transport
  (`python/kernelstudio/_kaggle.js`) in jsdom, without a browser:
  `node --test e2e/kaggle_mount.mjs` after `pnpm install` in `frontend/`.
* **`e2e/repository.mjs`** opens a repository with `launch(repo=...)` and
  with **Open a GitHub repository** on the welcome page.
  * It serves a small repository with a local `git daemon`, so it needs no
    network; `git` must be installed.
  * Nothing may be cloned or installed before the user confirms, and a
    repository that is already there must be shown, not cloned again.
* **`e2e/quickstart.mjs`** runs `notebooks/kaggle_quickstart.ipynb` (or,
  with `NB=colab`, the Colab one) cell by cell in the browser.
  * It waits where the instructions ask a person to wait, types in the
    terminal during the busy cell, and edits a file in the IDE's editor.
  * Start JupyterLab with `KERNELSTUDIO_WHEEL` set to the release wheel.
  * It fails if an automated step fails, or if the notebook's verdict
    claims a GUI it did not observe.
  * It runs the Jupyter provider, so it says nothing about Kaggle or
    Colab.
* **`e2e/comm_routing_repro.mjs`** reproduces the ipykernel 7.4 routing issue
  with a plain anywidget and no KernelStudio. It is meant for upstream
  reports and for checking new ipykernel releases.

## Notebooks

`notebooks/*.ipynb` are generated: edit `scripts/make_notebooks.py`, then run
`python scripts/make_notebooks.py notebooks`. Each install cell pins the
release wheel's SHA-256 (`WHEEL_SHA256`, `WHEEL_NAME`), so update both after
every wheel rebuild. `kaggle_quickstart.ipynb` and `colab_quickstart.ipynb`
are the 16-step validation notebooks that `MANUAL_VALIDATION.md` describes.

### Live checks (network)

With the wheel installed, `python scripts/live_git.py` clones and pulls a
public GitHub repository and pushes to a local bare remote, and
`python scripts/live_hub.py` exercises the model and dataset managers
against the public Hugging Face Hub with no token. Both go through the
runtime as the UI does and print a JSON summary; the results for this
release are in `docs/evidence/`.

### Audits

```bash
cargo audit && cargo deny check
(cd frontend && pnpm audit --prod)
pip-audit
python scripts/third_party_licenses.py --check
python scripts/check_budgets.py frontend
```

## Adding a runtime method

1. Implement it in the module that owns the area (`fs/`, `git.rs`, …) and
   add it to that module's dispatcher.
2. Validate every parameter. Use `confine` for paths. Use
   `ctx.require(feature)` if a provider can disable it. Return
   `confirmation_required` for anything destructive or remote unless
   `confirm: true`.
3. Do blocking work on `spawn_blocking`, never on the reactor threads.
4. Document it in docs/PROTOCOL.md. Add a test, and add it to the fuzz
   test's method list.

The protocol is versioned (`PROTOCOL_VERSION` in `ks-protocol`). Adding methods or
optional fields is compatible. Removing or changing them needs a version
bump.

## Style

* Rust: `cargo fmt`, clippy clean with `-D warnings`. The runtime has one
  `unsafe` block (`setsid` in `util.rs`, with a `SAFETY:` comment). Keep it
  that way unless there is no safe alternative.
* TypeScript: strict mode. HTML from content is only inserted through the
  DOMPurify-sanitized `Markdown` component (`views/EditorArea.tsx`).
* Python: the core package depends only on the standard library and
  anywidget (with traitlets). Optional dependencies stay in `adapters/`.
