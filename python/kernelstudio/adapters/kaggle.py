"""Kaggle models and datasets via the official ``kagglehub`` and ``kaggle`` packages."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, List

from . import AdapterError, SizeWatcher, progress, require

AUTH_HINT = (
    "Inside Kaggle notebooks, attached models and datasets need no credentials. Elsewhere, create an API token at "
    "kaggle.com/settings and provide KAGGLE_USERNAME and KAGGLE_KEY through your notebook's secrets manager."
)


def _version(pkg: str):
    try:
        from importlib.metadata import version

        return version(pkg)
    except Exception:
        return None


def status(args: Dict[str, Any]) -> Dict[str, Any]:
    cfg = Path(os.environ.get("KAGGLE_CONFIG_DIR") or Path.home() / ".kaggle") / "kaggle.json"
    return {
        "in_kaggle": Path("/kaggle/working").is_dir(),
        "kagglehub": _version("kagglehub"),
        "kaggle": _version("kaggle"),
        # Presence only: credentials are never read or returned.
        "credentials": {"env": bool(os.environ.get("KAGGLE_USERNAME") and os.environ.get("KAGGLE_KEY")), "file": cfg.exists()},
        "hint": AUTH_HINT,
    }


def _api():
    require("kaggle", "kaggle", "kaggle")
    try:
        from kaggle.api.kaggle_api_extended import KaggleApi  # type: ignore

        api = KaggleApi()
        api.authenticate()
        return api
    except Exception as e:
        raise AdapterError("auth_required", f"Kaggle API sign-in failed: {e}".split("\n")[0], AUTH_HINT) from None


def _row(obj: Any, fields: List[str]) -> Dict[str, Any]:
    out = {}
    for f in fields:
        for name in (f, f[0].upper() + f[1:]):
            v = getattr(obj, name, None)
            if v is not None:
                out[f] = v if isinstance(v, (int, float, str, bool)) else str(v)
                break
    return out


def dataset_search(args: Dict[str, Any]) -> List[Dict[str, Any]]:
    api = _api()
    try:
        items = api.dataset_list(search=str(args.get("query") or "")[:200], page=1)
    except Exception as e:
        raise AdapterError("failed", f"Kaggle dataset search failed: {e}".split("\n")[0]) from None
    return [_row(d, ["ref", "title", "totalBytes", "lastUpdated", "downloadCount", "licenseName", "usabilityRating"]) for d in list(items)[:50]]


def model_search(args: Dict[str, Any]) -> List[Dict[str, Any]]:
    api = _api()
    fn = getattr(api, "model_list", None) or getattr(api, "models_list", None)
    if fn is None:
        raise AdapterError("unsupported", "this version of the kaggle package cannot search models", "pip install -U kaggle")
    try:
        items = fn(search=str(args.get("query") or "")[:200])
    except Exception as e:
        raise AdapterError("failed", f"Kaggle model search failed: {e}".split("\n")[0]) from None
    return [_row(m, ["ref", "title", "subtitle", "author", "slug", "url"]) for m in list(items)[:50]]


def _handle(args: Dict[str, Any]) -> str:
    h = str(args.get("handle") or "").strip()
    if not h or h.startswith("-") or ".." in h or any(c.isspace() for c in h):
        raise AdapterError("bad_request", "a Kaggle handle like owner/name (datasets) or owner/model/framework/variation is required")
    return h


def _cache_dir(kind: str, handle: str) -> Path:
    base = Path(os.environ.get("KAGGLEHUB_CACHE") or Path.home() / ".cache/kagglehub")
    return base / kind / handle.split("/")[0]


def model_download(args: Dict[str, Any]) -> Dict[str, Any]:
    kh = require("kagglehub", "kagglehub", "kaggle")
    h = _handle(args)
    progress(stage="starting", handle=h)
    try:
        with SizeWatcher(lambda: _cache_dir("models", h), args.get("estimated_bytes")):
            path = kh.model_download(h)
    except Exception as e:
        raise AdapterError("failed", f"Kaggle model download failed: {e}".split("\n")[0], AUTH_HINT) from None
    return {"path": path, "handle": h}


def dataset_download(args: Dict[str, Any]) -> Dict[str, Any]:
    kh = require("kagglehub", "kagglehub", "kaggle")
    h = _handle(args)
    progress(stage="starting", handle=h)
    try:
        with SizeWatcher(lambda: _cache_dir("datasets", h), args.get("estimated_bytes")):
            path = kh.dataset_download(h)
    except Exception as e:
        raise AdapterError("failed", f"Kaggle dataset download failed: {e}".split("\n")[0], AUTH_HINT) from None
    return {"path": path, "handle": h}


OPS = {
    "status": status, "dataset_search": dataset_search, "model_search": model_search,
    "model_download": model_download, "dataset_download": dataset_download,
}
