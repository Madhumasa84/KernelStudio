"""KernelStudio: a Rust-powered, notebook-native agentic IDE.

>>> import kernelstudio
>>> studio = kernelstudio.launch()          # opens the IDE in this notebook
>>> studio.export("workspace.zip")          # manifest-based, credentials excluded
>>> studio.close()

Experiment tracking works in any Python process:

>>> from kernelstudio import Experiment
>>> run = Experiment("rl-training")
>>> run.log({"epoch": 1, "loss": 0.21, "reward": 120.5})
>>> run.finish()
"""

from ._version import __version__
from .experiments import Experiment

__all__ = ["__version__", "Experiment", "launch", "Studio", "current", "export", "restore", "colab_mount_drive"]


def launch(*args, **kwargs):
    """Start KernelStudio and display the IDE. See :func:`kernelstudio._studio.launch`."""
    from ._studio import launch as _launch

    return _launch(*args, **kwargs)


def current(headless_ok: bool = True):
    from ._studio import current as _current

    return _current(headless_ok)


def export(path="workspace.zip", **kwargs):
    """Export the workspace using the running (or a headless) session."""
    return current().export(path, **kwargs)


def restore(path="workspace.zip", dest="", **kwargs):
    """Restore a workspace archive using the running (or a headless) session."""
    return current().restore(path, dest, **kwargs)


def colab_mount_drive(mountpoint: str = "/content/drive") -> str:
    """Mount Google Drive in Colab (asks for your consent in Colab's own dialog)."""
    from .providers.colab import mount_drive

    return mount_drive(mountpoint)


def __getattr__(name):
    if name == "Studio":
        from ._studio import Studio

        return Studio
    raise AttributeError(name)
