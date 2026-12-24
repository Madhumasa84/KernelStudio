# Manual validation on Kaggle and Google Colab

These steps check release candidate **0.1.0rc2** in a real Kaggle or Colab
notebook and produce a report that the maintainers can use. You need no
knowledge of the repository. Allow 30 to 45 minutes per platform. No GPU is
used.

## What you need

| Item | Where |
|---|---|
| The wheel | `dist/kernelstudio-0.1.0rc2-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl` |
| Its SHA-256 | `f5bfb1334004c7713ac80f62e65de2b92b726fdc870986f0721ebfd54c5702d8` (also in `dist/SHA256SUMS`) |
| Kaggle notebook | `notebooks/kaggle_quickstart.ipynb` |
| Colab notebook | `notebooks/colab_quickstart.ipynb` |
| Accounts | A Kaggle account that is phone-verified, which Kaggle requires for Internet access. A Google account for Colab |
| Optional, for Steps 10 and 11 | A Claude subscription or Anthropic Console account (Claude Code). A ChatGPT or OpenAI account (Codex) |
| Browser | A desktop Chrome, Edge or Firefox |

Before uploading, check that the wheel is the right file. The command must
print the SHA-256 above:

```
sha256sum kernelstudio-0.1.0rc2-py3-none-manylinux2014_x86_64.manylinux_2_17_x86_64.whl
```

On macOS use `shasum -a 256 <file>`, on Windows `certutil -hashfile <file> SHA256`.

## How the notebooks work

* Run the cells **one at a time, from the top**, with Shift+Enter. Do not
  use *Run All* or Kaggle's *Save & Run All*. The IDE talks to Python
  between cells, and several steps need you to look at it.
* **AUTOMATED** cells check something and print `PASSED`, `FAILED` or
  `SKIPPED` with details. A failure does not stop the notebook: continue
  with the next cell.
* **MANUAL** steps ask you to do something in the IDE. You then record what
  you saw by replacing `None` with `True` or `False` in a cell, and run it.
* At the end, Step 16 writes a JSON report. It is sanitized: no home
  folder, host or user names, and nothing that looks like a key or token.
  Its `verdict` says whether the IDE was **observed working
  interactively**. It never says so for a run without your MANUAL
  observations.

## Part 1: Kaggle

### 1. Make the wheel available as a private dataset

1. On kaggle.com, click **Create**, then **New Dataset**.
2. Drag the wheel file in. Keep the file name and do not zip it. Give the
   dataset a name such as `kernelstudio-rc2-wheel`. Keep it **Private**.
   Click **Create**.

Alternatively, put the wheel at an `https://` address you control and paste
that address into `WHEEL_URL` in Step 3. The checksum is enforced either way.

### 2. Open the notebook

1. Click **Create**, then **New Notebook**. In the notebook, use **File >
   Import Notebook** and upload `kaggle_quickstart.ipynb`.
2. In the right sidebar, under **Session options**, set **Accelerator** to
   **None** and turn **Internet** on.
3. In the right sidebar, click **Add Input**. Choose **Your Work** or
   **Datasets**, find `kernelstudio-rc2-wheel`, and click **+**. The wheel
   now appears under `/kaggle/input/`.

### 3. Install and launch (Steps 0 to 7)

1. Run Steps 0, 1 and 2. They report the platform, Python, Linux, memory
   and whether Internet works.
2. Step 3 finds the wheel, checks its SHA-256 and installs it.
   * *No wheel with SHA-256 …*: the dataset is not attached, or it holds
     another file.
   * *already imported*: use **Run > Restart & clear cell outputs**, then
     start again from Step 0.
3. Steps 4 and 5 check the Rust runtime and report the widget transport
   and package versions.
4. Step 6 shows a probe. Wait until it says **100/100 round trips**, then
   run the check cell after it.
5. Step 7 launches the IDE in the cell output. Wait until the IDE's status
   bar at the bottom says **Connected**. Then run the check cell (7b), set
   its two MANUAL values and run it again.

### 4. Test the terminal (Step 8)

Step 8 runs a command in a terminal by itself. Then, in the IDE:

1. Click **+** in the terminal panel. A new terminal with a prompt opens.
2. Type `echo hello` and press Enter. The output should appear at once.
3. Type `python3 -c "print(sum(range(10**7)))"` quickly. Every character
   should appear as you type.
4. Run `top`, then press `q`. Run `vi`, then type `:q` and Enter. Both
   should draw correctly.
5. Type `a`, `b` and `dd` in the terminal. They must not add or delete
   notebook cells.
6. Run the **busy cell** (it waits 30 seconds). While it runs, type
   `echo busy` in the terminal and press Enter. Note whether the output
   appeared at once, only after the cell finished, or never.

Record the results in the MANUAL cell of Step 8. The busy-cell answer is
one of `"at once"`, `"after the cell finished"` or `"never"`.

### 5. Files and editor (Step 9)

1. Run Step 9.
2. In the IDE's **Explorer**, open `ks_quickstart/files/edit_me.py`.
3. Add the line `# edited in KernelStudio` and press **Ctrl+S**.
4. Run the check cell 9b. It confirms that your edit reached the disk.
   Then set the MANUAL values.

### 6. Claude Code and Codex (Steps 10 and 11)

**Is it allowed?** Coding agents send your prompts and code to Anthropic or
OpenAI. Run these steps only if Kaggle's terms
(https://www.kaggle.com/aup) and your project allow it. Otherwise leave
`AGENTS_PERMITTED = False`, and the steps are recorded as skipped.

**Signing in.** Choose one way:

* **API keys through Kaggle Secrets (recommended on Kaggle).** No secret is
  typed into the terminal.
  1. Use **Add-ons > Secrets** and add `ANTHROPIC_API_KEY` and/or
     `OPENAI_API_KEY`. Tick them for this notebook.
  2. In the settings cell before Step 10, set `USE_PLATFORM_SECRETS = True`
     and run it. It restarts KernelStudio. Wait for **Connected**.
  3. Codex: in a new IDE terminal, run
     `printenv OPENAI_API_KEY | codex login --with-api-key`.
* **Interactive sign-in**, in the agent's own terminal only.
  * Claude Code: choose a sign-in method, open the link it shows, then paste
    the code you get back into its terminal.
  * Codex: in a new IDE terminal, run `codex login --device-auth`. Open the
    link and enter the code shown.

  On Kaggle the terminal's text passes through hidden widget controls that
  Kaggle may save with the notebook. So on Kaggle, use only Codex's device
  code interactively, and do not use *Save Version* while a code is on
  screen. Claude Code's interactive sign-in asks you to paste a code into
  the terminal, so on Kaggle use the API key through Kaggle Secrets
  instead.

Never paste keys or codes into notebook cells. The notebook never reads,
stores or prints credentials. The IDE's agents panel has the same
instructions under **Sign-in help**.

Then, for each agent:

1. Set `AGENTS_PERMITTED = True` in the settings cell and run it.
2. Run Step 10 (Claude Code) or Step 11 (Codex). It installs the agent with
   the vendor's official installer, in a visible IDE terminal. Then it
   starts the agent in its own copy of a small Python project.
3. Sign in as above.
4. Run the next cell. It prints a task. Paste the task into the agent's
   terminal. When the agent asks before changing files or running commands,
   approve each request. Do not turn approvals off.
5. When the agent has finished, run the check cell (10b or 11b). It verifies
   the agent's work by itself: new files, a changed `main.py` and passing
   tests. Set the MANUAL values.
6. Afterwards, sign out: `/logout` in Claude Code, `codex logout` in a
   terminal. Delete any API key you created only for this test.

### 7. Run code, export, report (Steps 12 to 16)

1. Step 12 runs a multi-file Python project and its tests in an IDE
   terminal.
2. Step 13 trains a small model on the CPU. Open the IDE's **Experiments**
   view, look at the `quickstart-logreg` curves and set the MANUAL values.
3. Step 14 installs MuJoCo and runs a physics simulation on the CPU. Set
   `RUN_MUJOCO = False` to skip it.
4. Step 15 exports the project to a zip, restores it into another folder and
   compares every file.
5. Step 16 writes the report. The last cell closes KernelStudio and checks
   that no process is left.

### 8. Collect the results

1. Download `/kaggle/working/kernelstudio-quickstart-kaggle.json` from the
   **Output** section of the right sidebar.
2. Open it and read it before sharing. It lists package versions, folder
   names and your notes.
3. Take screenshots of:
   * the IDE showing Connected,
   * the terminal running `top`,
   * the busy-cell test,
   * each agent's first screen.

   Never capture sign-in pages, codes or keys.
4. Send the report and screenshots to the maintainers, for example attached
   to an issue.
5. Stop the session with the power button at the top. You may delete the
   private dataset afterwards.

## Part 2: Google Colab

1. Open https://colab.research.google.com. Use **File > Upload notebook**
   and choose `colab_quickstart.ipynb`.
2. Use **Runtime > Change runtime type** to choose **CPU**.
3. Open the **Files** panel (folder icon on the left). Use its upload
   button to upload the wheel into `/content`. Or set `WHEEL_URL` in
   Step 3.
4. **Free or paid runtime.** On a free runtime, Colab's FAQ restricts remote
   shells. KernelStudio therefore keeps its terminal and agents off.
   * Leave `PAID_RUNTIME = False` in Step 7. Steps 8, 10 and 11 are then
     recorded as skipped by design, and Steps 12 to 14 run in the notebook
     kernel.
   * Record `"n/a"` for the terminal MANUAL values.
   * Set `PAID_RUNTIME = True` only if you have permission and a positive
     compute-unit balance. Then follow Part 1, sections 4 and 6.
5. Run the cells one at a time, exactly as in Part 1, sections 3 to 7.
6. **Secrets on Colab.** Use the key icon on the left to add
   `ANTHROPIC_API_KEY` or `OPENAI_API_KEY`, and turn on **Notebook
   access**.
7. **Results.** Download `/content/kernelstudio-quickstart-colab.json` from
   the Files panel *before* the runtime is recycled. Then use **Runtime >
   Disconnect and delete runtime**.

## What counts as a pass

A platform counts as validated for this release only when all of these hold
in the report:

* `verdict.interactive_gui` is `observed working in this session`.
* `verdict.automated_failed` is empty, or only lists steps that the platform
  is expected to skip.
* `verdict.manual_false` is empty.
* `wheel_sha256` matches the SHA-256 above.

The report does not count as validation in any of these cases:

* It comes from *Save & Run All* or any other run without a browser.
* MANUAL values are missing.
* It was made with another wheel.

## If something goes wrong

| Symptom | What to do |
|---|---|
| The IDE says **Notebook kernel restarted. Reload the page and relaunch KernelStudio.** | Reload the browser page, run the cells again from Step 0 (Step 3 installs the same wheel again), and relaunch in Step 7 |
| The IDE shows **No reply from the notebook kernel** | Wait for any running cell to finish. If it persists, reload the page and relaunch |
| The probe in Step 6 stops below 100 | Run the check cell anyway (it records the failure) and continue |
| An agent install fails | Check that Internet is on. The install terminal in the IDE shows the installer's own error |
| Step 14 cannot install MuJoCo | Set `RUN_MUJOCO = False`, rerun the cell and note it in the report |

Do not change notebook files other than the MANUAL values and the switches
named here. If you have to, mention it when you send the report.
