"""Google Colab.

Colab's FAQ (research.google.com/colaboratory/faq.html) lists activities
disallowed on free-of-charge runtimes without a positive compute-unit
balance, including "remote control such as SSH shells, remote desktops" and
"bypassing the notebook UI to interact primarily via a web UI". KernelStudio
therefore starts on Colab in a reduced mode: no interactive terminal and no
coding agents. Users with a positive compute-unit balance and permission can opt in with
``launch(colab_paid_runtime=True)``; the IDE renders inside the notebook
output, never as a separate web UI.
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from typing import Dict, List

from .base import Feature, NotebookProvider, Root, Validation

POLICY_URL = "https://research.google.com/colaboratory/faq.html"


class ColabProvider(NotebookProvider):
    name = "colab"
    display_name = "Google Colab"
    validation = Validation(
        status="partial",
        evidence=[
            "The 2026-12-14 0.1.0rc2 live CPU report passed in free-tier reduced mode with 415 ms transport p95.",
            "Terminal and agents were disabled by design; full/paid mode remains unvalidated. A release requires a passing live quickstart report for the exact wheel.",
        ],
    )

    @classmethod
    def detect(cls) -> bool:
        if "google.colab" in sys.modules:
            return True
        if os.environ.get("COLAB_RELEASE_TAG") or os.environ.get("COLAB_GPU") is not None:
            return True
        try:
            return importlib.util.find_spec("google.colab") is not None
        except (ImportError, ValueError):
            return False

    @property
    def paid(self) -> bool:
        return self.options.get("colab_paid_runtime") is True

    def workspace_roots(self) -> List[Root]:
        roots = [Root("content", "/content", True, "Content (/content)")]
        drive = Path("/content/drive/MyDrive")
        if drive.is_dir():
            roots.append(Root("drive", str(drive), True, "Google Drive (MyDrive)"))
        return roots

    def data_dir(self) -> Path:
        env = os.environ.get("KERNELSTUDIO_DATA_DIR")
        return Path(env) if env else Path("/content/.kernelstudio")

    def transports(self) -> Dict[str, object]:
        t = super().transports()
        t["custom_widget_manager"] = "enabled by KernelStudio via google.colab.output.enable_custom_widget_manager()"
        t["notes"] = "Colab requires its custom widget manager for third-party widgets such as anywidget."
        return t

    def init_frontend(self) -> None:
        try:
            from google.colab import output  # type: ignore

            output.enable_custom_widget_manager()
        except Exception:
            pass

    def session_limits(self) -> List[str]:
        return [
            "Colab runtimes are time-limited (Colab documents up to 12 hours on the free tier) and are reclaimed when idle.",
            "Idle timeouts are not published and vary; KernelStudio does not keep sessions alive artificially.",
            "When the runtime is recycled, every terminal, agent and process stops.",
        ]

    def persistence(self) -> Dict[str, object]:
        return {
            "workspace_persists": False,
            "notes": [
                "/content is deleted when the runtime is recycled.",
                "Mount Google Drive yourself (kernelstudio.colab_mount_drive() or the Files panel) to keep files; "
                "KernelStudio never mounts Drive without your action.",
            ],
        }

    def restrictions(self) -> List[str]:
        r = [f"Follow Colab's usage policy: {POLICY_URL}"]
        if not self.paid:
            r.append(
                "Reduced mode: the interactive terminal and coding agents are disabled on Colab unless you confirm permission and a "
                "positive compute-unit balance with launch(colab_paid_runtime=True)."
            )
        return r

    def features(self) -> Dict[str, Feature]:
        f = super().features()
        if not self.paid:
            reason = (
                "Disabled on Colab by default: Colab's policy restricts remote shells on free-of-charge runtimes. "
                "If permitted and you have a positive compute-unit balance, relaunch with kernelstudio.launch(colab_paid_runtime=True). "
                f"See {POLICY_URL}"
            )
            f["terminal"] = Feature(False, reason)
            f["agents"] = Feature(False, reason)
        return f


def mount_drive(mountpoint: str = "/content/drive") -> str:
    """Mount Google Drive after the user's explicit consent in Colab's dialog."""
    from google.colab import drive  # type: ignore

    drive.mount(mountpoint)
    return mountpoint
