import hashlib
import contextlib
import io
import json
import shutil
import tempfile
import unittest
import zipfile
from pathlib import Path

from check_hosted_validation import GateError, main, validate_report


def make_wheel(path: Path) -> str:
    metadata = "Metadata-Version: 2.1\nName: kernelstudio\nVersion: 0.1.0rc3\n\n"
    with zipfile.ZipFile(path, "w") as wheel:
        wheel.writestr("kernelstudio-0.1.0rc3.dist-info/METADATA", metadata)
    return hashlib.sha256(path.read_bytes()).hexdigest()


def make_report(platform: str, digest: str) -> dict:
    kaggle = platform == "kaggle"
    return {
        "kind": "kernelstudio-quickstart",
        "notebook": f"{platform}_quickstart",
        "date": "2020-01-01T00:00:00Z",
        "kernelstudio": "0.1.0rc3",
        "wheel_sha256": digest,
        "environment": {"platform": platform, "expected": platform, "headless_batch_run": False},
        "steps": {
            **{step: {"status": "passed", "detail": {}} for step in ("1", "2", "3", "4", "5", "6", "7", "9", "9b", "12", "13", "15", "16")},
            **{step: {"status": "skipped", "detail": "not part of hosted release validation"} for step in ("10", "10b", "11", "11b")},
            "6": {"status": "passed", "detail": {"round_trips": 100, "p95_ms": 400, "max_ms": 900}},
            "8": {"status": "passed", "detail": {"first_command_ms": 450}} if kaggle else {
                "status": "skipped", "detail": "Disabled on Colab by default"
            },
        },
        "manual": {
            "7": {"ide_visible_in_the_output_cell": True, "status_bar_shows_connected": True},
            "8": {
                "new_terminal_opens_with_a_prompt": True if kaggle else "n/a",
                "typing_echoes_at_once": True if kaggle else "n/a",
                "fast_typing_without_pauses": True if kaggle else "n/a",
                "full_screen_programs_render": True if kaggle else "n/a",
                "terminal_keys_do_not_trigger_notebook_shortcuts": True if kaggle else "n/a",
                "busy_cell_input": "at once" if kaggle else "n/a",
            },
            "9": {
                "explorer_shows_the_quickstart_folder": True,
                "file_opens_in_the_editor": True,
                "ctrl_s_saves_without_a_notebook_shortcut_firing": True,
            },
            "13": {"experiments_view_shows_loss_and_accuracy_curves": True, "chart_axis_numbers_are_readable": True},
        },
        "verdict": {
            "interactive_gui": "observed working in this session",
            "automated_failed": [], "manual_not_recorded": [], "manual_false": [],
        },
    }


class HostedValidationGateTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.wheel = self.root / "kernelstudio-0.1.0rc3-py3-none-manylinux_x86_64.whl"
        self.digest = make_wheel(self.wheel)

    def tearDown(self):
        self.temp.cleanup()

    def check(self, platform, report):
        path = self.root / f"{platform}.json"
        path.write_text(json.dumps(report), encoding="utf-8")
        validate_report(path, platform, self.digest, "0.1.0rc3")

    def test_accepts_kaggle_live_responsive_report(self):
        self.check("kaggle", make_report("kaggle", self.digest))

    def test_accepts_colab_reduced_mode_report(self):
        self.check("colab", make_report("colab", self.digest))

    def test_main_accepts_reports_for_release_assets(self):
        for platform in ("kaggle", "colab"):
            report = self.root / f"kernelstudio-quickstart-{platform}.json"
            report.write_text(json.dumps(make_report(platform, self.digest)), encoding="utf-8")
        publish_dir = self.root / "publish"
        publish_dir.mkdir()
        shutil.copy2(self.wheel, publish_dir / self.wheel.name)

        self.assertEqual(main([str(self.root), "--publish-dir", str(publish_dir)]), 0)

    def test_main_rejects_a_different_pypi_wheel(self):
        for platform in ("kaggle", "colab"):
            report = self.root / f"kernelstudio-quickstart-{platform}.json"
            report.write_text(json.dumps(make_report(platform, self.digest)), encoding="utf-8")
        publish_dir = self.root / "publish"
        publish_dir.mkdir()
        (publish_dir / self.wheel.name).write_bytes(b"different wheel")

        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr):
            result = main([str(self.root), "--publish-dir", str(publish_dir)])
        self.assertEqual(result, 1)
        self.assertIn("same artifact", stderr.getvalue())

    def test_rejects_report_for_another_wheel(self):
        report = make_report("kaggle", "0" * 64)
        with self.assertRaisesRegex(GateError, "exact release wheel"):
            self.check("kaggle", report)

    def test_rejects_noninteractive_or_headless_validation(self):
        report = make_report("colab", self.digest)
        report["environment"]["headless_batch_run"] = True
        with self.assertRaisesRegex(GateError, "live interactive browser"):
            self.check("colab", report)

    def test_rejects_high_transport_latency(self):
        report = make_report("kaggle", self.digest)
        report["steps"]["6"]["detail"]["p95_ms"] = 501
        with self.assertRaisesRegex(GateError, "transport p95"):
            self.check("kaggle", report)

    def test_rejects_nonfinite_transport_latency(self):
        report = make_report("kaggle", self.digest)
        report["steps"]["6"]["detail"]["p95_ms"] = float("nan")
        with self.assertRaisesRegex(GateError, "transport p95"):
            self.check("kaggle", report)

    def test_rejects_kaggle_busy_cell_or_echo_regression(self):
        report = make_report("kaggle", self.digest)
        report["manual"]["8"]["busy_cell_input"] = "after the cell finished"
        with self.assertRaisesRegex(GateError, "busy cell"):
            self.check("kaggle", report)

    def test_rejects_missing_manual_gui_observation(self):
        report = make_report("colab", self.digest)
        report["manual"]["9"]["file_opens_in_the_editor"] = "n/a"
        with self.assertRaisesRegex(GateError, "manual observation 9.file_opens_in_the_editor"):
            self.check("colab", report)

    def test_rejects_colab_terminal_enabled_in_reduced_mode(self):
        report = make_report("colab", self.digest)
        report["steps"]["8"] = {"status": "passed", "detail": {}}
        with self.assertRaisesRegex(GateError, "supported reduced mode"):
            self.check("colab", report)

    def test_rejects_colab_terminal_observations_in_reduced_mode(self):
        report = make_report("colab", self.digest)
        report["manual"]["8"]["typing_echoes_at_once"] = True
        with self.assertRaisesRegex(GateError, "observations must be n/a"):
            self.check("colab", report)


if __name__ == "__main__":
    unittest.main()
