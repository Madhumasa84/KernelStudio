"""The provider interface: everything that differs between notebook platforms.

The Rust runtime and the frontend are identical everywhere. A provider only
describes the platform (workspace folders, transports, limits, policies)
and decides which features may be offered there. Features a platform does
not permit are disabled with a stated reason instead of failing at runtime.
"""

from __future__ import annotations

import os
import shutil
import socket
import sys
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Dict, List, Optional

FEATURES = ("terminal", "agents", "git", "models", "datasets", "experiments", "workspace")


@dataclass
class Root:
    id: str
    path: str
    writable: bool
    label: str


@dataclass
class Feature:
    enabled: bool = True
    reason: Optional[str] = None


@dataclass
class Validation:
    """What has actually been verified for this provider, and where."""

    status: str = "untested"  # untested | partial | validated
    evidence: List[str] = field(default_factory=list)


class NotebookProvider:
    name = "generic"
    display_name = "Notebook"
    #: Updated only from real sessions; see COMPATIBILITY.md.
    validation = Validation()

    def __init__(self, **options) -> None:
        self.options = options

    # -- detection and layout --------------------------------------------

    @classmethod
    def detect(cls) -> bool:
        return False

    def workspace_roots(self) -> List[Root]:
        return [Root("work", os.getcwd(), True, "Workspace")]

    def data_dir(self) -> Path:
        env = os.environ.get("KERNELSTUDIO_DATA_DIR")
        if env:
            return Path(env)
        return Path(self.workspace_roots()[0].path) / ".kernelstudio"

    # -- frontend --------------------------------------------------------

    def transports(self) -> Dict[str, object]:
        """Transports this platform offers between the browser and kernel."""
        return {"anywidget": _has("anywidget"), "ipywidgets": _has("ipywidgets"), "comm": True}

    def init_frontend(self) -> None:
        """Platform-specific setup needed before the widget can render."""

    # -- platform description --------------------------------------------

    def resources(self) -> Dict[str, object]:
        return {
            "cpus_visible": os.cpu_count(),
            "gpu": bool(shutil.which("nvidia-smi")) or bool(os.environ.get("NVIDIA_VISIBLE_DEVICES")),
            "tpu": bool(os.environ.get("TPU_NAME") or os.environ.get("COLAB_TPU_ADDR") or Path("/dev/accel0").exists()),
        }

    def session_limits(self) -> List[str]:
        return []

    def persistence(self) -> Dict[str, object]:
        return {"workspace_persists": True, "notes": []}

    def restrictions(self) -> List[str]:
        return []

    def known_incompatibilities(self) -> List[str]:
        return [
            "Some notebook frontends queue IDE actions while another cell is running. "
            "If input stalls, wait for the cell to finish.",
        ]

    def features(self) -> Dict[str, Feature]:
        f = {k: Feature() for k in FEATURES}
        if not shutil.which("git"):
            f["git"] = Feature(False, "git is not installed in this environment.")
        overrides = self.options.get("features") or {}
        for k, v in overrides.items():
            if k in f and v is False:
                f[k] = Feature(False, "Disabled by launch(features=...).")
        if f["terminal"].enabled is False:
            f["agents"] = Feature(False, f["terminal"].reason)
        return f

    # -- reporting -------------------------------------------------------

    def capabilities(self) -> Dict[str, object]:
        return {
            "provider": self.name,
            "display_name": self.display_name,
            "validation": asdict(self.validation),
            "transports": self.transports(),
            "terminal": self.features()["terminal"].enabled,
            "resources": self.resources(),
            "session_limits": self.session_limits(),
            "persistence": self.persistence(),
            "restrictions": self.restrictions(),
            "known_incompatibilities": self.known_incompatibilities(),
            "features": {k: asdict(v) for k, v in self.features().items()},
        }

    def diagnostics(self, network: bool = False) -> Dict[str, object]:
        d = {
            "python": sys.version.split()[0],
            "executable": sys.executable,
            "platform": sys.platform,
            "machine": os.uname().machine,
            "in_ipython_kernel": _in_kernel(),
            "roots": [dict(asdict(r), exists=Path(r.path).is_dir()) for r in self.workspace_roots()],
            "tools": {t: shutil.which(t) for t in ("git", "node", "npm", "bash", "nvidia-smi")},
            "packages": {p: _version(p) for p in ("anywidget", "ipywidgets", "ipykernel", "huggingface_hub", "kagglehub", "pyarrow")},
        }
        if network:
            d["internet"] = _internet()
        return d


def _has(mod: str) -> bool:
    import importlib.util

    return importlib.util.find_spec(mod) is not None


def _version(pkg: str) -> Optional[str]:
    try:
        from importlib.metadata import version

        return version(pkg)
    except Exception:
        return None


def _in_kernel() -> bool:
    try:
        from IPython import get_ipython

        ip = get_ipython()
        return ip is not None and getattr(ip, "kernel", None) is not None
    except Exception:
        return False


def _internet(host: str = "pypi.org") -> bool:
    """DNS + TCP reachability of a public package index (no data sent)."""
    try:
        with socket.create_connection((host, 443), timeout=3):
            return True
    except OSError:
        return False
