"""Notebook platform providers."""

from __future__ import annotations

from typing import Optional

from .base import FEATURES, Feature, NotebookProvider, Root, Validation
from .colab import ColabProvider, mount_drive
from .jupyter import JupyterProvider
from .kaggle import KaggleProvider

PROVIDERS = {p.name: p for p in (KaggleProvider, ColabProvider, JupyterProvider)}


def detect_provider(name: Optional[str] = None, **options) -> NotebookProvider:
    """Return the provider for this environment (or the one named)."""
    if name:
        try:
            return PROVIDERS[name](**options)
        except KeyError:
            raise ValueError(f"unknown provider {name!r}; choose one of {sorted(PROVIDERS)}") from None
    for cls in (KaggleProvider, ColabProvider):
        if cls.detect():
            return cls(**options)
    return JupyterProvider(**options)


__all__ = [
    "FEATURES",
    "Feature",
    "NotebookProvider",
    "Root",
    "Validation",
    "KaggleProvider",
    "ColabProvider",
    "JupyterProvider",
    "PROVIDERS",
    "detect_provider",
    "mount_drive",
]
