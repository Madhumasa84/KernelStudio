# Security audit of KernelStudio RC1 and RC2

## Optional dependencies in 0.1.0rc2 (2026-12-14)

**The optional dependency gate passes for 0.1.0rc2.** No advisory was
suppressed.

In rc1, the `[all]` extra on Python 3.9 resolved to releases with open
advisories: anyio, bleach, filelock, fsspec, pyarrow, requests, setuptools
and urllib3. On Python 3.10 it resolved to filelock 4.1.0. In each case the
fixed releases need a newer Python. They were the newest releases installable
on those interpreters, so no version bound could fix them.

rc2 adds the environment marker `python_version >= '3.11'` to every optional
dependency. It also raises pyarrow to 23.0.1, its first fixed release.

* On Python 3.9 and 3.10 the extras install nothing.
* The features that need them report: *"This feature needs a Python 3.11 or
  newer kernel … its dependencies have security advisories with no fixed
  release."*
* The core package (`anywidget` and its dependencies) keeps Python 3.9
  support.

| Resolution of `kernelstudio[all]` | Packages | pip-audit |
|---|---|---|
| Python 3.9 (core closure only) | 23 | No known vulnerabilities |
| Python 3.10 (core closure only) | 23 | No known vulnerabilities |
| Python 3.11 | 66 | No known vulnerabilities |
| Python 3.12 | 66 | No known vulnerabilities |
| Python 3.13 | 66 | No known vulnerabilities |

Evidence:

* [Resolution input](evidence/rc2-2026-12-14/audit/extras.in) and the
  [resolved sets](evidence/rc2-2026-12-14/audit/). They were made with
  `uv pip compile --python-version X --python-platform x86_64-manylinux_2_28`.
* The [audit output](evidence/rc2-2026-12-14/audit/pip-audit-rc2.txt).
* The rc1 findings per interpreter:
  [3.9](evidence/rc2-2026-12-14/audit/rc1-markers-3.9.txt) and
  [3.10](evidence/rc2-2026-12-14/audit/rc1-markers-3.10.txt).

**Remaining unsupported combinations.**

* Optional features on Python 3.9 and 3.10 are unavailable by design.
  Hosted platforms that still ship those Pythons get the core IDE only.
* A user can still run `pip install huggingface_hub` by hand on an old
  interpreter. KernelStudio then uses it, and that user carries the advisories
  listed above.
* The audit reflects the advisory databases on 2026-12-14. Re-run it before
  each release.

## Decision on 2026-12-13 (rc1)

**The optional dependency gate failed.** The previous acceptance of the Python 3.9 and 3.10 findings is superseded. The core package and the tested 3.12 optional resolution had no reported advisories. This assessment covers local code, installed artifacts and disposable JupyterLab sessions. Authenticated agent behavior and hosted isolation remain unverified.

| Dependency check | Observed result |
|---|---|
| RustSec and cargo deny | 1,641 advisories loaded against 144 dependencies. No vulnerability reported. Six duplicate-version warnings for bitflags, cfg_aliases, nix, syn, thiserror and thiserror-impl. |
| pnpm audit | No known vulnerabilities reported for the frontend or browser test project. |
| pip-audit core | No known findings in the tested Python 3.9, 3.10 and 3.12 resolutions. |
| [Optional 3.9](evidence/rc1-audit/extras-3.9.txt) | 52 scanner rows across anyio, bleach, filelock, fsspec, pyarrow, requests, setuptools and urllib3. Some IDs repeat. |
| [Optional 3.10](evidence/rc1-audit/extras-3.10.txt) | 44 scanner rows for filelock 4.1.0. |
| [Optional 3.12](evidence/rc1-audit/extras-3.12.txt) | No known findings. |

See [core and build logs](evidence/rc1-audit/dependencies.log), [resolution input](evidence/rc1-audit/extras.in) and [scanner output](evidence/rc1-audit/advisories.log). Optional requirements were resolved with uv pip compile for each target and audited separately. These rows include duplicates and overlap across interpreters. They do not count distinct remotely exploitable application flaws.

[PyPI metadata](https://pypi.org/project/filelock/#history) for filelock 4.2.1, 4.3.0 and 4.5.2 requires Python 3.11 or later. Pinning a corrected line on older interpreters would break resolution. A single-user notebook may reduce exposure to lock races, but this product also targets shared servers and consumes third-party data. That argument cannot cover the other Python 3.9 findings. Use Python 3.12 for extras and avoid shared writable caches. Before release, decide whether to raise the supported version for extras or supply verifiably patched dependencies. Re-resolve and audit again. Core version support was left unchanged.

## Current assurance and residual risks

* **Messages and flow control.** The active view must identify itself. Invalid message shapes, IDs and attachment indices are rejected. Packet and byte limits apply before the Python pump sends to Jupyter. Single-packet overhead, Jupyter queues and the browser need separate accounting. See [relay and lifecycle tests](evidence/rc1-audit/pytest.xml), [Rust cases](evidence/rc1-audit/rust.log) and [bounded load results](STRESS_TEST_REPORT.md).
* **Filesystem and export.** Tests exercise traversal, link replacement, read-only roots, revision conflicts, malformed archives, missing manifests and mismatched hashes. The experiment snapshot now has a private scratch directory and a verified length and SHA-256 before merge. Hashes detect corruption. An untrusted party could replace both data and manifest. Never execute restored code or deserialize unknown checkpoints based only on these checks. SIGKILL may leave temporary files.
* **Rendering and terminals.** Markdown sanitization and media URL switching have frontend regressions. Chromium ignored a synthetic OSC 52 clipboard write. Review of the [pre-fix split view](evidence/rc1-audit/prepaste-split.png) exposed double delivery on Ctrl+Shift+V. The terminal now relies on the native paste event. Terminal output can still misrepresent text. Review pasted commands before execution.
* **Commands and process scope.** Inspected argv handling, Git argument guards, cleanup and signals to managed processes. Rust's explicit unsafe block in util.rs registers a pre-exec hook limited to setsid. The application enforces file-service roots. **There is no operating-system sandbox.** A shell, installed CLI or trusted notebook can use the account's permissions. Local agent tests used empty configuration and never exercised credentials or approvals.
* **Synthetic credential checks.** A random marker in .env was absent from [saved notebook content, widget state, diagnostics, a missing-file error and the feasibility report](evidence/rc1-audit/privacy.json). A separate marker was absent from all ZIP members. The [browser checks](evidence/rc1-audit/interactive.json) checked localStorage and sessionStorage. Local screenshots came from disposable fixtures. Hosted captures are limited to the test notebooks and filtered output. No real authentication material was used. Explicitly printing a secret, pasting one at a visible prompt or placing it in unrecognized files can expose it. No general guarantee covers arbitrary outputs, browser caches or every screenshot pixel.
* **Review process.** The initial tree had no Git commit. The full no-index input exceeded JEV's input limit, so the changed untracked files were reviewed in groups alongside staged and unstaged diffs. [JEV](evidence/rc1-audit/jev.log) flagged Rust, Python and packaging as high risk with security scores 0.95, 0.92 and 0.90. [Feasibility](evidence/rc1-audit/jev-final.log) and [clipboard changes](evidence/rc1-audit/jev-clipboard.log) received additional review. The final clipboard and provider group rated high risk with 0.89 security sensitivity. A failing browser test on the previous wheel and the corrected single-insertion check on the final wheel verified the change. Test-need estimates below 0.70 were disregarded. See [reproductions and corrections](BUG_FIXES.md).

## Earlier project self-audit

The original control inventory and earlier fixes below are retained for traceability. Its test counts and performance observations refer to the supplied build. Current conclusions and advisory decisions are above.


## Result summary

| Area (Phase 2 §19) | Result | Evidence |
|---|---|---|
| IPC message injection | PASSED | Relay accepts only `req`/`note` from the active view, validates ids and methods, refuses `py:` ids: `python/tests/test_relay.py::test_relay_validates_and_batches`, `::test_session_ownership_between_views`; `frontend transport.test.ts` "ignores other views" |
| Malformed frames | PASSED | `ks-protocol` proptests `decode_never_panics`, `decode_random_bodies`, `rejects_*`; runtime `malformed_and_unknown_requests_get_errors_not_crashes`; Python `test_runtime_survives_kernel_side_garbage` |
| Oversized frames | PASSED | `oversized_frame_is_fatal_and_runtime_exits` (runtime exits, children stopped); `encode_refuses_oversized`; Python `test_limits_and_garbage` |
| Unauthorized methods | PASSED | `unknown_method` for unknown names; `disabled_features_are_refused_with_reason` (provider gates enforced by the runtime, not only hidden in the UI) |
| Protocol fuzzing | PASSED | `tests/fuzz.rs`: 3,000 requests in CI (fixed seed), plus 4 local runs of 3,000–4,000 requests with other seeds. Hostile parameters for 65 methods, raw junk notes; every request answered with a known code, no `internal`, nothing outside the roots changed, read-only root unchanged, no injection probe executed |
| Path traversal | PASSED | `rejects_traversal_and_absolute`, `filesystem_roundtrip_and_confinement`, fuzz (`outside_workspace` returned 70–105 times per run, never an escape) |
| Symlink races | PASSED | `swapped_directory_cannot_redirect` (directory replaced by a symlink mid-walk), `symlink_escape_is_refused`, `symlink_loops_terminate`, `symlinks_inside_root_work` |
| Unsafe filesystem writes | PASSED | `atomic_write_detects_conflicts`, `atomic_write_preserves_mode_and_writes_through_links`, `read_only_root_refuses_writes`, `remove_tree_does_not_follow_links`, `copy_tree_copies_links_as_links`, `fifo_open_does_not_block` |
| Concurrent file modification | PASSED | Revision conflicts (`atomic_write_detects_conflicts`); live e2e "External change to a dirty buffer shows a conflict instead of overwriting" and "Reload from disk keeps the agent's change" |
| XSS | PASSED | DOMPurify for Markdown (`misc.test.ts` "strips scripts, handlers, remote images and javascript: links"); media via `blob:` URLs in `<img>`/`<video>`; all other previews rendered as text (code review of `EditorArea.tsx`, `Hub.tsx`, `Experiments.tsx`) |
| Terminal escape-sequence abuse | PASSED (with residual risk) | xterm.js with `allowProposedApi: false`, default-off window operations, titles ignored, no auto-opened links (code review `terminals.ts`). Residual: sequences can alter displayed text (SECURITY.md) |
| Process argument injection | PASSED | `util.rs` argv-only commands (`which_finds_executables_only`, `display_hides_positional_python`); custom agent definitions validated (`validates_custom_agents`) |
| Git command injection | PASSED | `git_workflow_and_injection_guards` (option-like and invalid branch names refused, paths passed as literal pathspecs after `--`), `rev_and_arg_validation`, `url_validation`, fuzz probes `--upload-pack=…`, `--output=…`, `-c core.pager=…` never executed |
| Credential leakage | PASSED | `workspace_export_excludes_credentials_and_restores_safely`, `classifies_credentials_and_noise`, `detects_secret_shapes`, Python `test_headless_export_restore_excludes_credentials`, `test_kaggle_status_never_reveals_credentials`; live e2e "Export review lists .env as never exported" |
| Insecure archives | PASSED | `archive_checks` (traversal and absolute names, symlinks, missing manifest or listed file, ratio bomb), `extraction_stops_at_the_declared_size` (entry inflating past its declared size), `restore_rejects_hostile_archives` (end to end: traversal, absolute names, no manifest, not a zip, checksum mismatch, read-only destination). Duplicate entry names are refused by code review only: the zip writer used in tests cannot produce them |
| Resource exhaustion | PASSED | Bounded: in-flight requests (64), outbox (256), terminals (32), uploads (16), watches (512 + 64 polled), listings (≤5000/page), reads (6 MiB), previews (500 rows, 20k-row stats sample), export plan (100k files); `resources_snapshot_and_bounded_subscription` |
| Output flooding | PASSED | `output_flood_is_bounded_and_other_terminals_stay_responsive`, `acking_client_gets_a_flood_through_without_resend_loops`; bench: four 30 MB floods at once, interactive echo p90 65 ms, max 68 ms, peak RSS 26 MB (docs/PERFORMANCE.md); live e2e 30 MB flood, worst frame gap 67 ms |
| Unbounded memory | PASSED | Scrollback ring 2 MiB/terminal, 1 MiB credit window; runtime peak RSS 36 MB across all benchmarks including a 512 MB upload/download |
| Process leaks | PASSED | `processes_are_cleaned_up_when_the_pipe_closes`, `test_terminals_are_killed_on_close`, `reaps_only_unowned_zombie_children`, `owned_children_keep_their_exit_status_through_orphan_reaping`; live e2e "Kernel shutdown stops the runtime and its terminals" (1 runtime before, 0 after) |
| Process control scope | PASSED | `process_signals_only_for_managed_ids_and_kill_needs_confirm` |
| Agent authentication handling | PASSED | Code review: agents launched natively, no credential files read, no bypass flags (`agents.rs`); e2e runs Claude Code and Codex CLI with empty config directories and never sends a prompt; export blocks `.claude`, `.codex`, `.gemini`, `.claude.json` |
| Runtime shutdown failures | PASSED | Parent-death signal, SIGTERM/SIGHUP handling, pipe-close exit, fatal-protocol exit with child cleanup (`oversized_frame_is_fatal_and_runtime_exits`, `processes_are_cleaned_up_when_the_pipe_closes`) |

## Findings fixed during the audit

| Finding | Severity | Fix |
|---|---|---|
| The orphan reaper could collect the exit status of a child that a runtime command was still waiting for | Medium (wrong exit status, flaky behavior) | Owned-children registry; the reaper never reaps owned pids. Test `owned_children_keep_their_exit_status_through_orphan_reaping` (mutation-verified) |
| `git.status` reported "not a repository" for any `rev-parse` failure, hiding real errors | Low | Only "not a git repository" maps to `{repo: false}`; other failures return `command_failed` with a hint |
| Stale Git status responses could overwrite newer ones while typing a path | Low (misleading UI) | Generation counter and debounce in `Git.tsx` |
| Terminal replay after reconnect used one size for scrollback produced at several sizes, garbling full-screen programs | Low (display) | Size markers in the ring and segmented replay |
| `ENOTDIR`/`EISDIR` surfaced as raw `io` errors (found by the fuzz test) | Low (UX) | Mapped to `bad_request` with a plain message and hint |
| Parameters of `git.*`, `term.*`, `exp.*` and `agents.list` accepted unknown fields, so a misspelled `confirm` (e.g. `confrim`) was silently ignored instead of refused. The documented contract is strict parsing. `exp.*` also skipped validation entirely before the first run was recorded | Low (no bypass: a missing `confirm` still meant "not confirmed") | `deny_unknown_fields` on every parameter struct; `exp.*` parses before opening the database. Test in `malformed_and_unknown_requests_get_errors_not_crashes` |

## Reproduce

```bash
cargo test --workspace --locked            # includes tests/fuzz.rs
KS_FUZZ_SEED=7 KS_FUZZ_ITERS=20000 cargo test --locked --test fuzz -- --nocapture
cargo audit && cargo deny check
(cd frontend && pnpm audit)
pip install pip-audit && pip-audit
```

## Hosted CPU follow-up

Both hosted trials used synthetic files. The [Kaggle](evidence/kaggle-cpu-2026-12-13/report.json) and [Colab](evidence/colab-cpu-2026-12-13/initial.json) checks refused a stale write and an out-of-root listing and classified .env as blocked during planning. Kaggle refused input-root writes. This is application-level validation. No claim of OS sandboxing, cloud-wide credential isolation or authenticated agent safety follows.

[JEV](evidence/colab-cpu-2026-12-13/cloud-jev.log) flagged the relay and feasibility group as high risk (0.900 security sensitivity). Review covered ownership, bounded queuing, reply confirmation and teardown. An inactive view cannot fetch or acknowledge another view's queue. Regression tests exercise stale views and forced overflow. An acknowledgment is a diagnostic from the client and grants no privilege. No alternative network listener, login mechanism or terminal policy was introduced. The existing optional dependency findings remain open.

## Kaggle 7bdd84e3 follow-up

The experimental Kaggle transport serializes requests into synchronized Text and Label controls. Base64 provides no confidentiality. Idle clearing passed a local synthetic marker check but cannot revoke saved state. Do not authenticate agents or use secrets. JEV flagged the Studio and packaging group as high risk. Review covered relay delegation, invalid envelopes, replacement, restart, shutdown and installed assets. See [JEV](evidence/kaggle-adapter/jev2.log) and [tests](evidence/kaggle-adapter/python.xml).

## `data.stat` follow-up (2026-12-24)

The *Path traversal* row above did not hold for one method. `data.stat`
passed the client's path to a directory walk without workspace confinement.
With `..`, an absolute path or a symlink, it returned the number of files
and their total size for a folder outside the roots. It read no file
contents and changed nothing, which is why the fuzz test did not see it:
that test checks that nothing outside the roots changes. With a path such
as `/` the walk covered up to 200,000 entries, and the fuzz test then
sometimes timed out. Severity: low (metadata only; the client is the
user's own notebook page, and the IDE's frontend does not call this
method).

Fix: `data.stat` resolves its path with `fs::confine::resolve` like the
other methods, and runs off the async threads. Test:
`data_previews_are_sampled_and_confined` now asks for `../outside`, a
symlink to it and its absolute path, and expects `outside_workspace`.
The other callers of `Root::abs` pass a path that was resolved first, or
only compare paths. For a walk that is not enough: see the next section.

The same day, the resolver (`fs/confine.rs`) was changed to follow a
symlink in the final position when the caller asks for a directory. The
kernel answers `ENOTDIR` there, not `ELOOP`, so a link to a folder inside
the root was refused as "a file". The link goes through the same
expansion as every other link: relative targets are walked from held
directory fds, `..` cannot pass the root, and an absolute target must lie
inside the root. Tests: `symlinks_inside_root_work` (a linked folder
resolves to the folder; a linked file is still not a folder),
`symlink_escape_is_refused` (links to `/` and to `../../` asked for as
folders answer `outside_workspace`) and
`filesystem_roundtrip_and_confinement` (`fs.list` and `fs.watch`).

## Walks by name follow-up (2026-12-25)

*Path traversal* and "no path TOCTOU" did not hold for three walks. Each
resolved its folder with `fs::confine::resolve` and then gave the path to
`ignore::WalkBuilder`, which opens every folder by name. A folder inside
the root that was exchanged for a symlink in between sent the walk to the
link's target.

| Walk | Reported from outside the root |
|---|---|
| `data.stat`, `data.sources` | file count and total bytes |
| `fs.search` by name | file and folder names |
| `workspace.plan` | file names and sizes |

No file contents were exposed. Content search, `workspace.export` and the
plan's secret scan open each file through `resolve`. The race needs a
program that renames folders inside the workspace while a request runs.
Such a program already runs as the user (a cell, a terminal, an agent).
Severity: low.

Reproduction: a thread exchanges a folder with a link beside it
(`renameat2(RENAME_EXCHANGE)`, about 100,000 times a second). The folder
holds 8 files of 1 byte and the link's target 160 files of 1,000 bytes.
With sizing by path, the first `data.stat` of the test answers 65 to 84
files and 35,003 to 49,003 bytes (three runs). Before the fix, `fs.search`
answered `a/b/s2/f2`, a name found only outside, and `workspace.plan` a
size of 1,000 for a file of 1 byte.

Fix:

* `fs::tree_size` measures a folder from the fd that `resolve` opened.
  Each step is `openat(O_NOFOLLOW | O_DIRECTORY)` or
  `statat(AT_SYMLINK_NOFOLLOW)` relative to a held directory fd. Limits:
  200,000 entries (50,000 per source), 256 levels. `data.stat` and
  `data.sources` use it.
* `confine::lstat_exact` resolves an entry's path again and answers only
  when the entry is at that path with no link on the way. `fs.search`
  reports a name match, and `workspace.plan` lists an entry with the type
  and size from that answer, only when there is one. `workspace.plan` also
  looks for dependency files through `resolve`.

Tests, in `crates/ks-runtime`:

* `tree_walks_cannot_be_raced_out_of_the_root` runs all five methods 150
  times against three folders that are being exchanged, in a writable and
  in a read-only root. Every answer is the inside tree or a refusal. With
  only a subfolder exchanged, search and the plan still list the rest.
* `tree_size_counts_files_and_never_follows_links`,
  `tree_size_keeps_to_the_folder_it_was_given`,
  `tree_size_stops_at_the_depth_limit` and
  `lstat_exact_needs_the_entry_at_that_very_path`.
* Each guard was removed once to see a test fail: sizing by path in
  `data.stat` and in `data.sources`, opening a subfolder without
  `O_NOFOLLOW`, `statat` following links, search and the plan without
  `lstat_exact`, and `lstat_exact` accepting a path through a link.

Cost on a tree of 20,000 files, release build, median of 5: the plan went
from 420 to 525 ms, a name search with 2,000 results from 8 to 28 ms, and
`data.stat` from 71 to 51 ms.

Not changed:

* Search and the plan still walk by name (`ignore` is kept for
  `.gitignore` rules). A raced walk can enter the folder outside. Its
  entries are dropped, but `visited` in a search answer counts them, and
  the answer takes longer.
* While a name is changing, `resolve` can answer `io` in place of
  `outside_workspace`. Both are refusals.
* `fs.watch` gives the resolved path to the kernel by name. A raced watch
  would report the names of entries that change in the folder outside. The
  window is one system call. 58 raced watches in a scratch run reported
  nothing from outside. This has no regression test.
* A terminal's starting folder, Git's working tree and a job's arguments
  are paths given to another program, which runs with the user's own
  access.

## Code tools, run options and the notebook view (2026-12-25)

Three additions that take input from files of the workspace, which may be a
cloned repository.

* **`code.lint` and `code.format`** (`crates/ks-runtime/src/code.rs`). The
  path goes through workspace confinement. The file is read through it (at
  most 2 MiB) and piped to the tool; the tool is given a file name, not a
  path to open. `code.format` takes the text from the client and returns
  text: the runtime writes nothing. Output is bounded (16 MiB, 1000
  problems) and a tool is stopped after 30 seconds. The tools are found on
  a terminal's search path and get a terminal's environment, with colour
  forced off.
  * The tools read the project's configuration (`ruff.toml`,
    `pyproject.toml`, `rustfmt.toml`). That is data: rule choices and
    style. Linters that load plugins or code from the project (pylint,
    flake8) are not run, because lint happens when a file is opened.
  * Tests: `tests/code.rs` (stand-in tools record what they were given;
    a path outside the workspace, a file that is too large and binary
    files are refused or skipped; the real ruff and rustfmt when
    installed).
* **Run options** (`term.create` with `args`, `env`, `interpreter`,
  `cwd`). They are the user's command line and are not restricted, only
  bounded and well formed: every string is one argument, no shell is
  involved, variable names are checked, and the working folder goes through
  workspace confinement. The frontend splits what was typed into words and
  expands nothing.
  * The options live in the settings file, `.kernelstudio/settings.json` at
    the top of the workspace, as plain text. Their environment values may
    be secrets, and their interpreter is a command, so they stay there:
    `workspace.export` leaves the `run` part out of the archive's settings,
    and `workspace.restore` keeps the local `run` part whatever the archive
    holds (`settings::portable`, `settings::adopt`).
  * Not closed: the settings file is a file of the workspace. Whoever
    prepared the workspace's top folder (a repository with `.kernelstudio`
    checked in, when Jupyter is started inside it) sets run options and
    custom agents. A repository cloned into the workspace is a subfolder
    and is not read. This is residual risk 8 in `SECURITY.md`; it was
    already true of custom agent commands.
  * Tests: `run_takes_arguments_environment_folder_and_interpreter`
    (an argument of `$(touch /tmp/x); \`id\`` arrives as that text; a
    folder outside the workspace and malformed options are refused),
    `run_options_stay_out_of_workspace_archives`,
    `frontend/src/__tests__/run.test.tsx`.
* **Notebook view** (`frontend/src/lib/notebook.ts`,
  `frontend/src/lib/html.ts`). A `.ipynb` file is parsed as JSON and shown;
  no output is executed and no kernel is involved. HTML outputs and
  Markdown go through one sanitizer (`safeHtml`): DOMPurify without
  scripts, handlers, styles, forms, frames, `class` and `id`; remote images
  are replaced by their alt text; links open in a new tab without a
  referrer. Raster images become `data:` URLs only when their data is
  base64; SVG is only ever the source of an `<img>`. An output whose HTML
  shows nothing after sanitizing (a plot drawn by a script, a widget) falls
  back to its text form or to a note.
  * Tests: `frontend/src/__tests__/notebook.test.tsx` (scripts, handlers,
    `javascript:` links, remote images, forms, attribute injection through
    image data, IDE look-alike classes), and `e2e/editor.mjs` in a real
    browser: a notebook whose every cell tries to set a mark or load a
    remote image sets no mark, opens no dialog and sends no request.
  * Removing the base64 check or allowing `class` and `id` again makes
    these tests fail.

Not covered: a tool that is itself malicious (a `ruff` placed first on the
search path by something that already runs as the user), and bugs in the
tools' own configuration parsing.

## Python language servers (2026-12-25)

`crates/ks-runtime/src/lsp.rs` starts an installed language server when a
Python file is opened. A server reads files nobody opened, and answers with
paths and text that a cloned repository can influence.

* **Running a project's code.** Checked with a project made to be run by
  mistake: `json.py`, `math.py`, `black.py` and `sitecustomize.py` in its top
  folder, a `.venv/bin/python`, a `pyrightconfig.json` and a
  `.jedi/project.json` that name that environment, and a
  `.ropeproject/config.py`. Each program leaves a mark when it runs.
  * Started in the project's folder, pylsp imported the project's modules.
    Without an interpreter of its own, basedpyright ran the project's
    `.venv/bin/python`. Both are why servers start in `/` and are told the
    notebook's interpreter.
  * As they are started now, basedpyright 1.40.3, python-lsp-server 1.15.0
    (with mypy, pylint, flake8 and rope installed) and jedi-language-server
    0.47.0 left no mark: `real_servers_know_the_project` in `tests/lsp.rs`.
    It runs where a server is installed, which the hosted Rust job is not.
* **Downloads.** The PyPI package `pyright` 1.1.414 installs Node.js and an
  npm package when it is first started (read in its source). It is not on
  the list. basedpyright gets Node.js as an ordinary wheel at `pip install`.
* **Paths.** Every path from the client goes through workspace
  confinement before a server hears of it. Every location from a server is
  resolved and matched against the roots: inside, it becomes `(root, path)`;
  outside, it is a string that no method accepts.
* **Resources.** One server for each root, message sizes, queues, open
  files, items, problems and waiting times are bounded
  ([docs/PROTOCOL.md](PROTOCOL.md#language-servers)). A server that breaks
  the protocol or stops reading is killed, with its process group. It ends
  when it has had no file for 10 minutes, and with the runtime.
* **Text.** Hover and completion documentation is rendered from Markdown and
  goes through `safeHtml`. Messages and labels are text nodes.
* Tests: `tests/lsp.rs` with a stand-in server (a path and a symlink out of
  the workspace, files that are not Python, a disabled terminal feature, the
  idle stop, an oversize message, a crash, a server that prints or stops
  reading), the fuzz test (all `lsp.*` methods and notes),
  `frontend/src/__tests__/lsp.test.ts` (scripts and handlers in
  documentation), and `e2e/lsp.mjs` in a real browser.

Not covered: bugs in a server that a hostile source file could exploit while
it is analysed, and plugins that the user installed for pylsp beyond those
named above.
