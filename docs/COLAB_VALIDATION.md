# Google Colab validation

## Source build on a free CPU session (2026-12-25)

A wheel built from the source tree (not the rc2 release) ran in reduced mode
in signed-in Windows Chrome 159.0.8154.113, driven by a script, with Python
3.13.18, ipykernel 6.17.1 and ipywidgets 7.7.1. **This is not a release-gate report:**
the full quickstart was not completed and no report was exported.

* The IDE connected. The terminal and agents were off, with the reason shown.
* **No language server started,** as intended where the terminal is off, and
  the IDE did not suggest installing one. Problems from ruff were shown.
* The file service check passed, and an edit saved with Ctrl+S was on disk
  (steps 9 and 9b).
* The probe completed 100 of 100 round trips: median 306 ms, p95 516 ms, and
  one of 10.95 s. That is above the gate's limits (p95 500 ms, 2 s at most). Its
  cell was scrolled out of view at first and another test ran at the same time;
  it was not repeated.

Not tried: full mode, Format, run options, the notebook view, and a GPU.

## 0.1.0rc2 hosted quickstart (2026-12-14)

The live CPU quickstart passed in free-tier reduced mode, with a 415 ms
transport-probe p95. The terminal and agents were skipped by design; this is
not evidence for paid-mode terminal support. See the [full report](evidence/rc2-windows-chrome/README.md)
and [sanitized JSON](evidence/rc2-windows-chrome/kernelstudio-quickstart-colab.json).
Future releases must validate the exact wheel from the draft release in the
same reduced mode and upload its report before PyPI approval.

**Reduced CPU workspace rendered. Full mode and GPU BLOCKED.** On 2026-12-13 the signed-in Windows Chrome 159.0.8154.59 session opened the [feasibility notebook](../notebooks/feasibility_colab.ipynb) and selected [CPU](evidence/colab-cpu-2026-12-13/colab-runtime.png). Drive was never mounted. The terminal and coding agents remained disabled. The notebook was uploaded to Colab and remains in the account.

## Initial trial

The [installer failed](evidence/colab-cpu-2026-12-13/colab-diagnostic.png) because this Colab runtime also exposed /kaggle/input. Giving /content priority in a Colab kernel [installed c4ad9163](evidence/colab-cpu-2026-12-13/colab-install.png). Automatic provider detection correctly selected Colab. The custom manager rendered the IDE. The [binary probe and callback](evidence/colab-cpu-2026-12-13/colab-probe.png) produced 100 replies and a successful call through output.register_callback, google.colab.kernel.invokeFunction and Rust. A standard ipywidgets Textarea returned the [report](evidence/colab-cpu-2026-12-13/initial.json).

The initial report showed 13 passed and the terminal skipped. Its transport pass was misleading. [Explorer](evidence/colab-cpu-2026-12-13/colab-workspace.png) and [Resources](evidence/colab-cpu-2026-12-13/colab-wait.png) stayed empty, even after redisplay. Python counted outgoing batches without knowing whether the browser received them. The [delivery control](evidence/colab-cpu-2026-12-13/colab-acks.png) acknowledged both inline replies and none of the four delayed worker or event-loop sends. The Python process exited cleanly and the first VM was released.

## Corrected wheel

In a fresh CPU session the [fb6bdd9f rebuild](evidence/colab-cpu-2026-12-13/colab-retest.png) populated the explorer with the synthetic Python fixture and showed a green connection indicator. The notebook used the checked installer and reduced launch with a 570 pixel height. The [fixes](BUG_FIXES.md) use the existing widget channel and require a matched response acknowledgment. Fetches stop while hidden or after ten seconds without a new request once all requests have settled. Changes that arrive while idle may only appear on the next interaction. Continuous background delivery remains unverified.

The [editor opened audit_colab.py](evidence/colab-cpu-2026-12-13/colab-opened.png). Changing 42 to 420 and pressing Ctrl+S [updated the buffer](evidence/colab-cpu-2026-12-13/colab-dashboard.png). A separate [notebook assertion](evidence/colab-cpu-2026-12-13/colab-saved.png) verified the saved bytes. The same dashboard showed a CPU graph, two visible cores and RAM usage. A positive connection indicator alone would not have met these criteria.

The [workflow output](evidence/colab-cpu-2026-12-13/colab-ml.png) shows 100 binary samples, 11 project files, both pairs of passing unit tests, 20 verified hashes, 24 recovered metrics and identical 141/150 scores. A later attempt to collect evidence accidentally re-executed the workflow cell. The [existing-directory guard](evidence/colab-cpu-2026-12-13/colab-repeat-guard.png) stopped it before overwriting files. The [final report](evidence/colab-cpu-2026-12-13/report.json) uses that repeat's feasibility checks, the completed binary probe and fresh reads of both saved evaluations. It records **13 passed, zero failed and one skipped**. The skipped terminal is disabled by design. The runtime exited with code 0. Colab returned to the Reconnect state after releasing the VM. No full-mode session, refresh recovery, hosted restart, GPU, authenticated agent or unrestricted policy approval is claimed.

## Policy and reduced mode

Reviewed the [official FAQ](https://research.google.com/colaboratory/faq.html) on 2026-12-13, especially “Which activities are restricted in Colab?” and resource limits. The free managed tier restricts remote control such as SSH and remote desktops, and bypassing the notebook UI to work primarily through a web UI. A paid subscription can revert to those limits when compute units run out. General prohibitions still apply, including proxy connections and anti-abuse circumvention.

Use normal in-notebook programming only. By default terminal and agents are disabled. This also prevents terminal-backed actions such as remote Git commands. No policy endorsement of an embedded IDE was found. The reduced mode keeps notebook-native editing, file and experiment views available by design. Leave the opt-in false if there is any doubt. A literal True is a user attestation of permission and positive compute units, never proof of eligibility. KernelStudio cannot verify billing state. Close any existing session before changing mode. Stop discretionary functions if eligibility changes.

## Validating a release wheel

Use [colab_quickstart.ipynb](../notebooks/colab_quickstart.ipynb) and follow
[MANUAL_VALIDATION.md](../MANUAL_VALIDATION.md) with the exact x86_64 wheel
downloaded from the draft release. Keep the default reduced mode and upload the
sanitized `kernelstudio-quickstart-colab.json` to that same draft. This does
not establish terminal or agent support.

* The notebook pins the rc2 wheel by SHA-256 and enables Colab's custom widget manager before the transport probe.
* Keep reduced mode for the release gate. Paid-mode terminal checks require a separate, explicitly permitted validation.
* It writes a sanitized report, `/content/kernelstudio-quickstart-colab.json`.
* In reduced mode, the steps that need the terminal are skipped, with the reason Colab's provider gives. Such a run cannot establish terminal compatibility.

## Live procedure (rc1)

1. In an authorized account open [feasibility_colab.ipynb](../notebooks/feasibility_colab.ipynb), choose CPU and upload the [pinned wheel](evidence/colab-cpu-2026-12-13/SHA256SUMS) to /content via Files. Use a fresh kernel. Leave PAID_RUNTIME false for the reduced-mode check.
2. Execute the installer and launch cell separately. The Colab provider calls `google.colab.output.enable_custom_widget_manager()` before presenting the anywidget. Check frontend_transport, the 100 binary ping replies and a standard ipywidgets slider. If the custom manager fails, run its enable call explicitly in a troubleshooting cell to expose the error. The current initializer catches exceptions.
3. Run the optional callback diagnostic. It registers a fixed ping using `output.register_callback`, invokes it via `google.colab.kernel.invokeFunction` and logs the response to the browser console. This can isolate JavaScript-to-Python failures. It does not implement a streaming fallback. Test unsolicited runtime events through the actual widget. Inspect the notebook console for unsupported modules, CSP or dropped buffers.
4. Confirm reduced controls are disabled. Only with current permission and positive compute units, close the session and run a separate opt-in trial following [Jupyter validation](JUPYTER_VALIDATION.md) and [agent validation](AGENT_VALIDATION.md). Record the mode. A free-tier session cannot establish terminal compatibility.
5. Save the JSON from /content before recycling the runtime. Test refresh, restart and teardown separately. Retain sanitized evidence privately. Only then consider a [GPU check](LIVE_VALIDATION_REPORT.md#gpu-check). Never disable provider safeguards or open a tunnel.
