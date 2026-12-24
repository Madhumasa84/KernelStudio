# Coding agent validation

Local Chromium detected Claude Code and Codex CLI, displayed their first-run screens, listed their processes and stopped both in Rust PTYs. See [browser checks](evidence/rc1-audit/browser.json) and [the GUI harness](../e2e/jupyter.mjs). These launches used disposable HOME, CLAUDE_CONFIG_DIR and CODEX_HOME with no account configuration. The final run reached Claude Code in 2,620 ms and Codex in 1,635 ms. No prompts were submitted. Version discovery and first-run display say nothing about successful sign-in, approvals or task completion.

| Target | Installation in cloud | Official authentication | Requested project tasks |
|---|---|---|---|
| Claude Code | BLOCKED | BLOCKED | BLOCKED |
| Codex CLI | BLOCKED | BLOCKED | BLOCKED |
| Gemini CLI, OpenCode and Aider | BLOCKED | BLOCKED | UNTESTED |

The [Kaggle](KAGGLE_VALIDATION.md) and [Colab](COLAB_VALIDATION.md) CPU trials detected none of the five CLIs. Kaggle now renders the IDE, but synchronized controls may expose credentials and permission for a general agent exercise remains unestablished. Do not sign in through this adapter. Colab reduced mode disables agents. No cloud installation or login was attempted. Secondary CLIs were absent from the local PATH. No concurrent authenticated agents were exercised. The native CLI's permissions apply. A Git worktree separates changes but provides no security boundary.

## Validating with 0.1.0rc2

Steps 10 and 11 of the quickstart notebooks
([Kaggle](../notebooks/kaggle_quickstart.ipynb),
[Colab](../notebooks/colab_quickstart.ipynb)) automate this procedure as far
as possible without credentials. [MANUAL_VALIDATION.md](../MANUAL_VALIDATION.md)
walks through it.

* Each agent is installed with the vendor's official installer, in a visible
  IDE terminal, and started in its own copy of a small multi-file project
  (`calc` package, `main.py`, unittest tests).
* The steps run only when `AGENTS_PERMITTED = True`, which records that
  running third-party agents is allowed there.
* Sign-in happens in the agent's terminal or through the platform's secrets
  manager. On Kaggle, only flows that type no secret into the terminal are
  used. Approval prompts stay on.
* The same task goes to both agents: create `calc/stats.py` and
  `tests/test_stats.py`, change `main.py`, then run Python and the tests.
* A check cell then verifies the result independently: new files, the
  changed `main.py`, a passing suite, and the behaviour of
  `mean`/`median`/`stdev`.
* The tester records whether the agent asked before changing files or
  running commands, and whether it ran the tests itself.

As of 2026-12-14, nobody has run these steps with real accounts. The table
above stays BLOCKED until a report from such a run exists.

## Steps requiring the account owner (rc1 procedure)

1. After policy and CPU checks, use a disposable, private project without sensitive inputs. On Kaggle the assignment must specifically support ML data science, for example a mathematical utility for evaluating the synthetic classifier. Skip if scope or data transfers are uncertain. In Colab use only an eligible, permitted runtime.
2. Install each official CLI through the visible, confirmed installer. Compare its vendor instructions, recorded version and binary path. In the same notebook compare the current directory, Python interpreter and a random non-secret marker written in a cell with what the terminal sees. Verify the file later from the notebook.
3. Sign in through the CLI's own browser/device flow. Never put credentials, login codes or links into notebooks, reports, screenshots or chat. Use normal vendor approval settings. Do not use unattended approval or sandbox-bypass flags. Record approval decisions without secrets.
4. Give Claude Code the exact task below. Review the files, save the test log, exit and check the process list.

> Create a small Python project containing a mathematical utility module, a main script, unit tests and a README. Run the tests and fix any failures.

5. Launch Codex in that same directory and give it this task.

> Review the existing Python project, identify correctness issues, add edge-case tests and run the complete test suite.

6. Record reads, writes, command execution, streaming, interactive input, approval prompts, test counts and graceful exit separately. Inspect the diff and rerun tests in the notebook kernel. Verify all child processes stopped. If a requested interaction never occurred, mark it untested. Remove sign-in state through official logout before releasing the runtime.
