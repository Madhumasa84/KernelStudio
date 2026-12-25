"""Standard Jupyter (JupyterLab, Notebook 7, JupyterHub, VS Code Jupyter): the reference transport."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Dict, List

from .base import NotebookProvider, Root, Validation


class JupyterProvider(NotebookProvider):
    name = "jupyter"
    display_name = "Jupyter"
    validation = Validation(
        status="partial",
        evidence=[
            "Verified in JupyterLab 4.6.7 (jupyter_server 2.21, ipywidgets 8.1.9, jupyterlab_widgets 3.0.17,"
            " anywidget 0.11) with ipykernel 7.3.0 and 7.4.0 on Linux x86_64 on 2026-12-14: browser checks"
            " passed, including signed-out Claude Code and Codex startup, terminal input during a busy cell"
            " (p95 under 200 ms in repeated runs) and kernel restart recovery (see COMPATIBILITY.md).",
            "The same browser checks passed on 2026-12-25 in Jupyter Notebook 7.7.0, and in JupyterLab 4.7.0"
            " behind JupyterHub 6.3.0 with one local user (ipykernel 7.4.0 in both).",
            "VS Code, and JupyterHub deployments with containers, single sign-on or a remote proxy, have not"
            " been verified yet.",
        ],
    )

    @classmethod
    def detect(cls) -> bool:
        try:
            from IPython import get_ipython

            ip = get_ipython()
            return ip is not None and getattr(ip, "kernel", None) is not None
        except Exception:
            return False

    def workspace_roots(self) -> List[Root]:
        root = self.options.get("root") or os.getcwd()
        return [Root("work", str(Path(root).resolve()), True, f"Workspace ({Path(root).resolve().name or '/'})")]

    def persistence(self) -> Dict[str, object]:
        return {"workspace_persists": True, "notes": ["Files live on the Jupyter server's disk."]}

    def known_incompatibilities(self) -> List[str]:
        return super().known_incompatibilities() + [
            "Verified with JupyterLab 4 and Jupyter Notebook 7. Classic Notebook (< 7, with ipywidgets enabled)"
            " should work the same way but has not been verified.",
            "If the notebook kernel is restarted from outside this page (another tab or the server's REST API),"
            " JupyterLab cannot reconnect existing widgets: reload the page and relaunch KernelStudio. Restarting"
            " from JupyterLab's Kernel menu needs no reload.",
        ]
