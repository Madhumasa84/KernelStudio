"""Kaggle Notebooks (primary target)."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Dict, List

from .base import NotebookProvider, Root, Validation


class KaggleProvider(NotebookProvider):
    name = "kaggle"
    display_name = "Kaggle"
    validation = Validation(
        status="partial",
        evidence=[
            "The 2026-12-14 0.1.0rc2 live CPU report rendered the IDE but failed terminal responsiveness: 569.4 ms transport p95, 8.81 s idle echo, and 35.15 s during a busy cell.",
            "Do not enter credentials, sign in to agents or use sensitive data while widget values may be retained. A release requires a passing live quickstart report for the exact wheel.",
        ],
    )

    @classmethod
    def detect(cls) -> bool:
        return bool(os.environ.get("KAGGLE_KERNEL_RUN_TYPE") or os.environ.get("KAGGLE_URL_BASE")) or Path("/kaggle/working").is_dir()

    def workspace_roots(self) -> List[Root]:
        roots = [Root("working", "/kaggle/working", True, "Working (/kaggle/working)")]
        if Path("/kaggle/input").is_dir():
            roots.append(Root("input", "/kaggle/input", False, "Input datasets (read-only)"))
        if Path("/kaggle/temp").is_dir():
            roots.append(Root("temp", "/kaggle/temp", True, "Temp (not saved)"))
        return roots

    def transports(self) -> Dict[str, object]:
        t = super().transports()
        t["notes"] = "Kaggle uses built-in ipywidgets controls and a JavaScript output. Payloads can appear in widget state during transfer."
        return t

    def session_limits(self) -> List[str]:
        return [
            "Sessions have a maximum run time (Kaggle documents 12 hours for CPU/GPU sessions) and stop after inactivity.",
            "GPU and TPU time is limited by a weekly quota.",
            "When the session ends, every terminal, agent and process stops.",
        ]

    def persistence(self) -> Dict[str, object]:
        return {
            "workspace_persists": False,
            "notes": [
                "/kaggle/working is saved as notebook output only when you save a version (Kaggle limits its size).",
                "/kaggle/input is read-only. /kaggle/temp is discarded.",
                "Use workspace export, a Git remote, Kaggle datasets or the Hugging Face Hub to keep work.",
            ],
        }

    def restrictions(self) -> List[str]:
        return [
            "Internet access can be switched off in notebook settings; agent installs, git clone/push and model downloads then fail.",
            "Follow Kaggle's terms and competition rules (some competitions forbid internet access or external data).",
            "Terminal input and output pass through two hidden ipywidgets controls, and Kaggle may keep their latest"
            " values with the notebook. So sign coding agents in only in ways that type no secret into the terminal:"
            " an API key stored in Kaggle Secrets, or a device-code sign-in such as codex login --device-auth. Do not"
            " paste sign-in codes into the terminal, and do not Save Version while a sign-in code is on screen.",
        ]
