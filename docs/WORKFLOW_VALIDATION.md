# CPU workflow and recovery

The [workflow harness](../e2e/workflow.py) ran via %run in a disposable local Jupyter kernel on the first rebuild, ccbc4774 and 9aae29b4. The last packaging changes affected terminal paste and busy-cell guidance. The ML and restore code stayed unchanged. It created ml-project entirely through the Studio file RPCs, then used a Rust PTY in the project directory to run pip, pytest and `python run_pipeline.py`. The harness used a headless Studio for deterministic execution. A separate browser run displayed the resulting plot. No hosted resources were involved.

The fixture includes the requested data, notebooks, src, tests and outputs directories, four Python modules, a test module, requirements, YAML configuration, runner and README. The Python environment had been provisioned with binary packages. The offline requirements installation found the packages already present. A separate core-only run [failed on missing PyYAML](evidence/rc1-audit/missing-dependency.log). Reinstall project dependencies before running a restored checkout. The archive does not recreate a virtual environment.

## Numerical checks

* Seed 42 produced 600 rows with eight features and 297 positives. The exploration notebook read the CSV and checked dimensions and finite values. Training consumed the inspection JSON.
* The scaler was fit on 450 training examples. An SGD logistic classifier trained for 12 epochs. Each epoch logged validation accuracy and log loss in SQLite. The final score was 0.94 on 150 held-out examples. The [training log](evidence/rc1-audit/training.log) shows the curve, including the small late increase in loss.
* The evaluation notebook reloaded the locally produced joblib checkpoint and NumPy test split, then computed 141 correct classifications and log loss 0.21500669988955456 directly from the predicted probabilities. The script checked agreement to 1e-10. Only load checkpoints you trust.
* Two model tests passed before and after restoration. Both notebooks ran twice through nbclient with separate child kernels on the same machine. Native orchestration is **NOT IMPLEMENTED**. Cross-session notebook connectivity is **UNTESTED**.

## Archive result

[Machine-readable output](evidence/rc1-audit/workflow.json) and [restored log](evidence/rc1-audit/restored.log) document the rerun. ZIP CRCs and all 20 file hashes matched. The manifest included requirements.txt and a pip freeze entry. The selected checkpoint, JSON, plot and notebook outputs were restored. A random synthetic value in .env was absent from every member and from Studio diagnostics.

The first runtime closed before copying the archive to a new directory and starting another Rust runtime with a fresh database. One experiment run and 24 metric rows returned. Both used the same installed interpreter. Historical artifact URIs still refer to the original absolute path. The relative project path outputs/model.joblib works after restoration. Treat that distinction as a portability limitation.

Eight exports across four workers passed CRC checks. Terminating the test runtime during a replacement export left the previous archive intact and one hidden temporary file. The restarted runtime restored the previous archive. No process, live terminal, agent session, interpreter environment or device state was recovered. See [recovery log](evidence/rc1-audit/recovery.log).

## Robotics

[The optional experiment](../e2e/pendulum.py) ran from the rendered terminal under JupyterLab with CPU-only EGL and Mesa llvmpipe. MuJoCo 3.17.0 advanced a hinged pendulum through 800 steps of 5 ms. The angle ranged from −1.04428 to 1.04236 radians. FFmpeg encoded 80 RGB frames at 320×240, 20 fps, into [four seconds of WebM](evidence/rc1-audit/pendulum.webm). The browser opened a [frame](evidence/rc1-audit/frame.png), advanced [playback](evidence/rc1-audit/video.png) beyond 0.3 seconds and displayed the [ML plot](evidence/rc1-audit/loss.png). Editor actions were issued while the command was running. No sustained simulation-latency guarantee follows. MuJoCo remains optional.

## Hosted Kaggle CPU reproduction

The [live run](evidence/kaggle-cpu-2026-12-13/kaggle-ml.png) adapted the same harness to the working root in the c4ad9163 wheel. The notebook called Studio file and PTY APIs to create ml-project, verify requirements with offline pip, run two pytest tests and execute the pipeline, including both nbclient notebooks. The 12-epoch SGD model correctly classified 141 of 150 examples with log loss 0.21500669988955456. A second notebook evaluated the saved checkpoint. The [loss image](evidence/kaggle-cpu-2026-12-13/kaggle-pty.png) rendered through a standard widget.

ZIP CRCs, all 20 file digests, requirements.txt and the selected model were checked without a pip freeze. A fresh headless Rust runtime and separate experiment database restored 20 files and 24 metric rows. The rerun matched the [original score](evidence/kaggle-cpu-2026-12-13/report.json) exactly. Both runtimes shared one Kaggle kernel and Python environment. Neither independent hosted-session restoration nor live process restoration was demonstrated.

## Hosted Colab CPU reproduction

The [reduced-mode trial](COLAB_VALIDATION.md) used the same synthetic project as Kaggle. Studio created the project via file RPCs in /content. Colab notebook Python launched the offline dependency check, pytest and run_pipeline.py with the project as cwd. No interactive shell was enabled. The script ran both nbclient notebooks, inspected the dataset, logged 12 epochs, saved the plot and checkpoint and evaluated it. Studio exported the workspace and restored to a different directory and experiment database using a fresh Rust runtime in the same hosted VM.

The [first completed cell](evidence/colab-cpu-2026-12-13/colab-ml.png) verified ZIP CRCs, 20 SHA-256 hashes, requirements.txt, checkpoint presence, 24 restored metric rows, two tests before and after restoration and identical rerun scores. [Reading both saved evaluations again](evidence/colab-cpu-2026-12-13/report.json) gave 141/150, accuracy 0.94 and loss 0.21500669988955456. The later repeat stopped at the existing project guard. Use fresh directories for a new run.

## Repeat the hosted experiments

Use an empty private CPU workspace. After the automated feasibility checks and before closing Studio, paste the [Kaggle cell](evidence/kaggle-cpu-2026-12-13/ml-cell.txt) or [Colab cell](evidence/colab-cpu-2026-12-13/ml-cell.txt) into a new code cell in the same kernel. The cells rely on the feasibility notebook's studio, report, feasibility and REPORT_PATH variables. In Colab the original run included the reporting prefix and experiment in one cell. These snapshots isolate the experiment body. No API credentials are needed.

Check that ml-project, ml-restored, ks-ml-audit.zip and .ks-restore-db are absent first. These validation cells assume the dependencies already exist and run pip with --no-index. Each script runs in the project directory with one BLAS thread. Review the code before execution. On Kaggle use only a permitted ML task. Run the workflow once and keep the report and archive private. Download the results before disconnecting.
