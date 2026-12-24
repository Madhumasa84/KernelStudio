# Manual validation on Kaggle and Google Colab

These steps check the exact x86_64 wheel attached to a draft release in a real
Kaggle or Colab notebook. They produce a report that the PyPI release gate
checks. You need no knowledge of the repository. Allow 30 to 45 minutes per
platform. No GPU is used.

## What you need

| Item | Where |
|---|---|
| The wheel | The x86_64 wheel asset from the draft GitHub release |
| Its SHA-256 | The matching entry in that release's `SHA256SUMS` |
| Kaggle notebook | `notebooks/kaggle_quickstart.ipynb` |
| Colab notebook | `notebooks/colab_quickstart.ipynb` |
| Accounts | A Kaggle account that is phone-verified, which Kaggle requires for Internet access. A Google account for Colab |
| Browser | A desktop Chrome, Edge or Firefox |

Before uploading, verify the wheel against the draft release's checksum file:

```
sha256sum -c SHA256SUMS --ignore-missing
```

On macOS use `shasum -a 256 <file>`, on Windows `certutil -hashfile <file> SHA256`.
In a temporary copy of each quickstart notebook, set `WHEEL_NAME` and
`EXPECTED_SHA256` to the exact draft wheel filename and digest. Do not commit
that temporary copy; the report must name and hash the actual wheel.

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
   dataset a name such as `kernelstudio-release-wheel`. Keep it **Private**.
   Click **Create**.

Alternatively, put the wheel at an `https://` address you control and paste
that address into `WHEEL_URL` in Step 3. The checksum is enforced either way.

### 2. Open the notebook

1. Click **Create**, then **New Notebook**. In the notebook, use **File >
   Import Notebook** and upload `kaggle_quickstart.ipynb`.
2. In the right sidebar, under **Session options**, set **Accelerator** to
   **None** and turn **Internet** on.
3. In the right sidebar, click **Add Input**. Choose **Your Work** or
   **Datasets**, find `kernelstudio-release-wheel`, and click **+**. The wheel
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

### 6. Coding agents (Steps 10 and 11)

Agent sign-in and authenticated tasks are not part of the hosted release gate.
Leave `AGENTS_PERMITTED = False` on Kaggle and Colab for these validation runs.
Kaggle's synchronized widget values may be retained, and its transport is not
confidential; do not enter credentials, load platform secrets into agents, or
mount sensitive data. The notebooks mark every agent observation `n/a` and
report the agent steps as skipped.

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
   * the busy-cell test.

   Do not capture agent screens, sign-in pages, codes, keys or other sensitive
   content. Screenshots are optional supporting evidence.
4. Upload the sanitized report to the draft GitHub release as
   `kernelstudio-quickstart-kaggle.json`.
5. Stop the session with the power button at the top. You may delete the
   private dataset afterwards.

## Part 2: Google Colab

1. Open https://colab.research.google.com. Use **File > Upload notebook**
   and choose `colab_quickstart.ipynb`.
2. Use **Runtime > Change runtime type** to choose **CPU**.
3. Open the **Files** panel (folder icon on the left). Use its upload
   button to upload the wheel into `/content`. Or set `WHEEL_URL` in
   Step 3.
4. For release validation, keep `PAID_RUNTIME = False` in Step 7. Colab's
   reduced mode is the supported scope: Steps 8, 10 and 11 are skipped, and
   terminal observations are recorded as `"n/a"`. Paid-mode checks are
   separate and do not qualify this release gate.
5. Run the cells one at a time, exactly as in Part 1, sections 3 to 7.
6. **Results.** Download `/content/kernelstudio-quickstart-colab.json` from
   the Files panel *before* the runtime is recycled. Then use **Runtime >
   Disconnect and delete runtime. Upload the sanitized report to the draft
   GitHub release as `kernelstudio-quickstart-colab.json`.

## What counts as a pass

A platform counts as validated for this release only when all of these hold
in the report:

* `verdict.interactive_gui` is `observed working in this session`.
* `verdict.automated_failed` is empty, or only lists steps that the platform
  is expected to skip.
* `verdict.manual_false` is empty.
* `wheel_sha256` matches the SHA-256 above.
* Manual checks confirm the IDE is visible and connected, the explorer/editor
  saves work, and experiment curves/axes are readable.

The release workflow applies these additional latency and mode checks:

* Step 6 includes at least 100 round trips, p95 at most 500 ms and max at most
  2,000 ms.
* Kaggle Step 8 passes; `typing_echoes_at_once` and
  `fast_typing_without_pauses` are `true`; `busy_cell_input` is `at once`.
  The prompt, full-screen programs and keyboard-shortcut checks must also pass.
* Colab Step 8 is skipped by the provider in reduced mode; all terminal
  observations are `n/a`, and terminal/agent support are not claimed.
* Agent steps 10/11 and their task checks remain skipped on both hosted
  platforms.
* The report and x86_64 wheel are uploaded to the same draft release. The
  report's version and SHA-256 must match that exact wheel.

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

The only allowed edits in each temporary notebook copy are the release
wheel's `WHEEL_NAME`/`EXPECTED_SHA256` and the MANUAL values. Keep the
release-gate switches at Kaggle agents off and Colab reduced mode. Do not
upload the temporary notebook copy or any unsanitized report.
