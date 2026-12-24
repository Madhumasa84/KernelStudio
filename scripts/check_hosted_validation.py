#!/usr/bin/env python3
"""Fail a PyPI release unless both hosted-platform reports validate its wheel."""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
import zipfile
from datetime import datetime, timedelta, timezone
from email.parser import BytesParser
from pathlib import Path

MAX_TRANSPORT_P95_MS = 500
MAX_TRANSPORT_SAMPLE_MS = 2_000
KAGGLE_TERMINAL_P95_MS = 500
KAGGLE_REQUIRED_STEPS = ("1", "2", "3", "4", "5", "6", "7", "8", "9", "9b", "12", "13", "15", "16")
COLAB_REQUIRED_STEPS = ("1", "2", "3", "4", "5", "6", "7", "9", "9b", "12", "13", "15", "16")


class GateError(ValueError):
    pass


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def wheel_version(path: Path) -> str:
    with zipfile.ZipFile(path) as wheel:
        metadata_files = [name for name in wheel.namelist() if name.endswith(".dist-info/METADATA")]
        if len(metadata_files) != 1:
            raise GateError(f"expected one wheel METADATA file in {path.name}")
        metadata = BytesParser().parsebytes(wheel.read(metadata_files[0]))
    if (metadata.get("Name") or "").lower().replace("_", "-") != "kernelstudio":
        raise GateError(f"{path.name} is not a KernelStudio wheel")
    version = metadata.get("Version")
    if not version:
        raise GateError(f"wheel version is missing in {path.name}")
    return version


def _report_value(report: dict, *keys):
    value = report
    for key in keys:
        if not isinstance(value, dict) or key not in value:
            raise GateError(f"report is missing {'.'.join(keys)}")
        value = value[key]
    return value


def _check_number(value, label: str, limit: int) -> None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise GateError(f"{label} must be a number")
    if not math.isfinite(value) or value < 0 or value > limit:
        raise GateError(f"{label} is {value:g} ms; limit is {limit} ms")


def _require_manual_true(report: dict, step: str, fields: tuple[str, ...]) -> None:
    observations = _report_value(report, "manual", step)
    for field in fields:
        if observations.get(field) is not True:
            raise GateError(f"manual observation {step}.{field} must be true")


def validate_report(path: Path, platform: str, expected_sha: str, version: str) -> None:
    try:
        report = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise GateError(f"cannot read {path.name}: {exc}") from exc

    expected_notebook = f"{platform}_quickstart"
    if _report_value(report, "kind") != "kernelstudio-quickstart":
        raise GateError(f"{path.name}: unexpected report kind")
    if _report_value(report, "notebook") != expected_notebook:
        raise GateError(f"{path.name}: expected notebook {expected_notebook}")
    if _report_value(report, "kernelstudio") != version:
        raise GateError(f"{path.name}: report version does not match release wheel {version}")
    if _report_value(report, "wheel_sha256").lower() != expected_sha:
        raise GateError(f"{path.name}: report does not match the exact release wheel SHA-256")
    timestamp = _report_value(report, "date")
    if not isinstance(timestamp, str):
        raise GateError(f"{path.name}: report date is missing")
    try:
        observed_at = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError as exc:
        raise GateError(f"{path.name}: report date is invalid") from exc
    if observed_at.tzinfo is None or observed_at > datetime.now(timezone.utc) + timedelta(minutes=5):
        raise GateError(f"{path.name}: report date must include a valid timezone and not be in the future")

    environment = _report_value(report, "environment")
    if environment.get("platform") != platform or environment.get("expected") != platform:
        raise GateError(f"{path.name}: report was not produced on {platform}")
    if environment.get("headless_batch_run") is not False:
        raise GateError(f"{path.name}: a live interactive browser session is required")

    verdict = _report_value(report, "verdict")
    if verdict.get("interactive_gui") != "observed working in this session":
        raise GateError(f"{path.name}: the GUI was not observed working in a live session")
    for field in ("automated_failed", "manual_not_recorded", "manual_false"):
        values = verdict.get(field)
        if not isinstance(values, list) or values:
            raise GateError(f"{path.name}: {field} must be an empty list; got {values!r}")

    steps = _report_value(report, "steps")
    required_steps = KAGGLE_REQUIRED_STEPS if platform == "kaggle" else COLAB_REQUIRED_STEPS
    for step in required_steps:
        if _report_value(steps, step, "status") != "passed":
            raise GateError(f"{path.name}: required quickstart step {step} did not pass")
    for step in ("10", "10b", "11", "11b"):
        if _report_value(steps, step, "status") != "skipped":
            raise GateError(f"{path.name}: hosted release validation must keep agent tasks skipped")

    _require_manual_true(report, "7", ("ide_visible_in_the_output_cell", "status_bar_shows_connected"))
    _require_manual_true(report, "9", (
        "explorer_shows_the_quickstart_folder", "file_opens_in_the_editor", "ctrl_s_saves_without_a_notebook_shortcut_firing",
    ))
    _require_manual_true(report, "13", ("experiments_view_shows_loss_and_accuracy_curves", "chart_axis_numbers_are_readable"))

    round_trips = _report_value(steps, "6", "detail", "round_trips")
    if isinstance(round_trips, bool) or not isinstance(round_trips, int) or round_trips < 100:
        raise GateError(f"{path.name}: transport probe must include at least 100 round trips")
    _check_number(_report_value(steps, "6", "detail", "p95_ms"), "transport p95", MAX_TRANSPORT_P95_MS)
    _check_number(_report_value(steps, "6", "detail", "max_ms"), "transport max", MAX_TRANSPORT_SAMPLE_MS)

    if platform == "kaggle":
        terminal = _report_value(steps, "8")
        if terminal.get("status") != "passed":
            raise GateError(f"{path.name}: Kaggle terminal check must pass")
        _check_number(_report_value(terminal, "detail", "first_command_ms"), "Kaggle terminal first command", MAX_TRANSPORT_SAMPLE_MS)
        _require_manual_true(report, "8", (
            "new_terminal_opens_with_a_prompt", "typing_echoes_at_once", "fast_typing_without_pauses",
            "full_screen_programs_render", "terminal_keys_do_not_trigger_notebook_shortcuts",
        ))
        manual = _report_value(report, "manual", "8")
        if manual.get("busy_cell_input") != "at once":
            raise GateError(f"{path.name}: terminal input must remain responsive during a busy cell")
    else:
        terminal = _report_value(steps, "8")
        if terminal.get("status") != "skipped" or "Disabled on Colab by default" not in str(terminal.get("detail", "")):
            raise GateError(f"{path.name}: Colab release evidence must validate the supported reduced mode")
        manual = _report_value(report, "manual", "8")
        if any(manual.get(field) != "n/a" for field in (
            "new_terminal_opens_with_a_prompt", "typing_echoes_at_once", "fast_typing_without_pauses",
            "full_screen_programs_render", "terminal_keys_do_not_trigger_notebook_shortcuts", "busy_cell_input",
        )):
            raise GateError(f"{path.name}: Colab terminal observations must be n/a in reduced mode")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("release_assets", type=Path, help="directory downloaded from the draft GitHub release")
    parser.add_argument("--publish-dir", type=Path, required=True, help="directory containing the wheels passed to PyPI")
    args = parser.parse_args(argv)

    try:
        wheels = [p for p in args.release_assets.glob("kernelstudio-*.whl") if p.name.endswith("_x86_64.whl")]
        if len(wheels) != 1:
            raise GateError(f"expected one x86_64 wheel in {args.release_assets}; found {len(wheels)}")
        wheel = wheels[0]
        version = wheel_version(wheel)
        expected_sha = sha256(wheel)
        publish_wheels = [p for p in args.publish_dir.glob("kernelstudio-*.whl") if p.name.endswith("_x86_64.whl")]
        if len(publish_wheels) != 1:
            raise GateError(f"expected one x86_64 wheel in PyPI artifacts {args.publish_dir}; found {len(publish_wheels)}")
        if sha256(publish_wheels[0]) != expected_sha:
            raise GateError("the wheel queued for PyPI is not the same artifact that was live-validated")
        for platform in ("kaggle", "colab"):
            report = args.release_assets / f"kernelstudio-quickstart-{platform}.json"
            validate_report(report, platform, expected_sha, version)
            print(f"PASS: {platform} live evidence matches {wheel.name}")
    except (GateError, OSError, zipfile.BadZipFile) as exc:
        print(f"RELEASE GATE FAILED: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
