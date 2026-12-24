"""Hugging Face Hub: model and dataset search, metadata, downloads, cache."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import AdapterError, SizeWatcher, progress, require

PICKLE_WEIGHTS = ["*.bin", "*.pt", "*.pth", "*.ckpt", "*.pkl", "*.pickle", "*.h5", "*.msgpack"]
MAX_LIMIT = 50


def _hf():
    return require("huggingface_hub", "huggingface_hub", "hub")


def _err(e: Exception, repo: str) -> AdapterError:
    name = type(e).__name__
    if name == "GatedRepoError":
        return AdapterError(
            "gated", f"{repo} is gated: you must accept its terms first.",
            f"Open https://huggingface.co/{repo}, accept the conditions, then sign in with `huggingface-cli login` "
            "in a terminal or provide an HF_TOKEN secret.",
        )
    if name in ("RepositoryNotFoundError", "RevisionNotFoundError", "EntryNotFoundError"):
        return AdapterError("not_found", f"{repo}: {e}".split("\n")[0], "Check the name and revision. Private repositories need a token.")
    if name in ("LocalEntryNotFoundError", "OfflineModeIsEnabled") or "ConnectionError" in name:
        return AdapterError("failed", f"cannot reach the Hugging Face Hub: {e}".split("\n")[0], "Check that internet access is enabled for this notebook.")
    return AdapterError("failed", f"{name}: {e}".split("\n")[0])


def _limit(args: Dict[str, Any]) -> int:
    return max(1, min(int(args.get("limit") or 20), MAX_LIMIT))


def _license(info: Any) -> Optional[str]:
    card = getattr(info, "card_data", None) or getattr(info, "cardData", None)
    lic = None
    if card is not None:
        lic = card.get("license") if isinstance(card, dict) else getattr(card, "license", None)
    if not lic:
        for t in getattr(info, "tags", None) or []:
            if t.startswith("license:"):
                lic = t.split(":", 1)[1]
    if isinstance(lic, (list, tuple)):  # model cards may list several
        lic = ", ".join(str(x) for x in lic if x)
    return str(lic) if lic else None


def search(args: Dict[str, Any]) -> List[Dict[str, Any]]:
    hf = _hf()
    api = hf.HfApi()
    kw: Dict[str, Any] = {"limit": _limit(args), "sort": args.get("sort") or "downloads"}
    if args.get("query"):
        kw["search"] = str(args["query"])[:200]
    if args.get("task"):
        kw["pipeline_tag"] = str(args["task"])
    if args.get("library"):
        kw["library"] = str(args["library"])
    try:
        models = list(api.list_models(**kw))
    except Exception as e:
        raise _err(e, "search") from None
    return [
        {
            "id": m.id, "downloads": getattr(m, "downloads", None), "likes": getattr(m, "likes", None),
            "task": getattr(m, "pipeline_tag", None), "library": getattr(m, "library_name", None),
            "gated": getattr(m, "gated", None), "last_modified": getattr(m, "last_modified", None),
            "tags": (getattr(m, "tags", None) or [])[:20],
        }
        for m in models
    ]


def _files(info: Any) -> List[Dict[str, Any]]:
    out = []
    for s in getattr(info, "siblings", None) or []:
        size = getattr(s, "size", None)
        if size is None and getattr(s, "lfs", None):
            lfs = s.lfs
            size = lfs.get("size") if isinstance(lfs, dict) else getattr(lfs, "size", None)
        out.append({"name": s.rfilename, "size": size})
    return out


def _weights_summary(files: List[Dict[str, Any]]) -> Dict[str, Any]:
    import fnmatch

    names = [f["name"] for f in files]
    has_st = any(n.endswith(".safetensors") for n in names)
    pickle = [n for n in names if any(fnmatch.fnmatch(n, p) for p in PICKLE_WEIGHTS)]
    total = sum(f["size"] or 0 for f in files)
    preferred = sum(
        f["size"] or 0 for f in files if not (has_st and any(fnmatch.fnmatch(f["name"], p) for p in PICKLE_WEIGHTS))
    )
    return {"safetensors": has_st, "pickle_files": pickle[:50], "total_size": total, "preferred_size": preferred}


def info(args: Dict[str, Any]) -> Dict[str, Any]:
    hf = _hf()
    repo = str(args.get("repo_id") or "")
    if not repo:
        raise AdapterError("bad_request", "repo_id is required")
    try:
        i = hf.HfApi().model_info(repo, revision=args.get("revision"), files_metadata=True)
    except Exception as e:
        raise _err(e, repo) from None
    files = _files(i)
    tags = getattr(i, "tags", None) or []
    config = getattr(i, "config", None) or {}
    remote_code = "custom_code" in tags or bool(isinstance(config, dict) and config.get("auto_map"))
    return {
        "id": i.id, "sha": getattr(i, "sha", None), "revision": args.get("revision") or "main",
        "task": getattr(i, "pipeline_tag", None), "library": getattr(i, "library_name", None),
        "license": _license(i), "gated": getattr(i, "gated", None), "private": getattr(i, "private", None),
        "downloads": getattr(i, "downloads", None), "likes": getattr(i, "likes", None),
        "last_modified": getattr(i, "last_modified", None), "tags": tags[:50],
        "files": files[:2000], "requires_remote_code": remote_code,
        "url": f"https://huggingface.co/{i.id}", **_weights_summary(files),
        "notes": (
            ["This model needs custom code (trust_remote_code). KernelStudio never runs it; read the code before opting in yourself."]
            if remote_code else []
        ),
    }


def dataset_search(args: Dict[str, Any]) -> List[Dict[str, Any]]:
    hf = _hf()
    kw: Dict[str, Any] = {"limit": _limit(args), "sort": args.get("sort") or "downloads"}
    if args.get("query"):
        kw["search"] = str(args["query"])[:200]
    try:
        ds = list(hf.HfApi().list_datasets(**kw))
    except Exception as e:
        raise _err(e, "search") from None
    return [
        {"id": d.id, "downloads": getattr(d, "downloads", None), "likes": getattr(d, "likes", None),
         "gated": getattr(d, "gated", None), "last_modified": getattr(d, "last_modified", None),
         "tags": (getattr(d, "tags", None) or [])[:20]}
        for d in ds
    ]


def dataset_info(args: Dict[str, Any]) -> Dict[str, Any]:
    hf = _hf()
    repo = str(args.get("repo_id") or "")
    try:
        i = hf.HfApi().dataset_info(repo, revision=args.get("revision"), files_metadata=True)
    except Exception as e:
        raise _err(e, repo) from None
    files = _files(i)
    return {
        "id": i.id, "sha": getattr(i, "sha", None), "license": _license(i), "gated": getattr(i, "gated", None),
        "private": getattr(i, "private", None), "downloads": getattr(i, "downloads", None),
        "tags": (getattr(i, "tags", None) or [])[:50], "files": files[:2000],
        "total_size": sum(f["size"] or 0 for f in files), "url": f"https://huggingface.co/datasets/{i.id}",
        "has_loading_script": any(f["name"].endswith(".py") for f in files),
    }


def token_status(args: Dict[str, Any]) -> Dict[str, Any]:
    hf = _hf()
    token = hf.get_token() if hasattr(hf, "get_token") else hf.HfFolder.get_token()
    out: Dict[str, Any] = {"token_present": bool(token)}
    if token and args.get("check"):
        try:
            out["user"] = hf.whoami().get("name")
        except Exception as e:
            out["error"] = str(e).split("\n")[0]
    out["hint"] = "Sign in with `huggingface-cli login` in a terminal, or add an HF_TOKEN secret in your notebook settings."
    return out


def cache(args: Dict[str, Any]) -> Dict[str, Any]:
    hf = _hf()
    try:
        info = hf.scan_cache_dir()
    except Exception as e:  # no cache yet
        return {"repos": [], "size_on_disk": 0, "warnings": [str(e)]}
    repos = []
    for r in sorted(info.repos, key=lambda r: -r.size_on_disk):
        repos.append({
            "repo_id": r.repo_id, "repo_type": r.repo_type, "size_on_disk": r.size_on_disk, "nb_files": r.nb_files,
            "last_accessed": r.last_accessed, "path": str(r.repo_path),
            "revisions": [{"commit": rv.commit_hash, "size_on_disk": rv.size_on_disk, "refs": sorted(rv.refs)} for rv in r.revisions],
        })
    return {"repos": repos, "size_on_disk": info.size_on_disk, "warnings": [str(w) for w in info.warnings][:20]}


def remove(args: Dict[str, Any]) -> Dict[str, Any]:
    """Delete cached revisions. Only commits present in the HF cache can be named."""
    hf = _hf()
    repo, rtype = args.get("repo_id"), args.get("repo_type", "model")
    info = hf.scan_cache_dir()
    match = [r for r in info.repos if r.repo_id == repo and r.repo_type == rtype]
    if not match:
        raise AdapterError("not_found", f"{repo} is not in the cache")
    wanted = set(args.get("revisions") or [rv.commit_hash for rv in match[0].revisions])
    hashes = [rv.commit_hash for rv in match[0].revisions if rv.commit_hash in wanted]
    if not hashes:
        raise AdapterError("not_found", "none of those revisions are cached")
    strategy = info.delete_revisions(*hashes)
    freed = strategy.expected_freed_size
    strategy.execute()
    return {"freed": freed, "revisions": hashes}


def _download(args: Dict[str, Any], repo_type: str) -> Dict[str, Any]:
    hf = _hf()
    repo = str(args.get("repo_id") or "")
    if not repo:
        raise AdapterError("bad_request", "repo_id is required")
    revision = args.get("revision")
    allow = args.get("allow_patterns") or None
    ignore = list(args.get("ignore_patterns") or [])
    total = args.get("estimated_bytes")
    if repo_type == "model" and allow is None and args.get("prefer_safetensors", True):
        try:
            files = _files(hf.HfApi().model_info(repo, revision=revision, files_metadata=True))
            if _weights_summary(files)["safetensors"]:
                ignore += PICKLE_WEIGHTS
        except Exception as e:
            raise _err(e, repo) from None
    local_dir = args.get("local_dir_path")
    cache_root = Path(os.environ.get("HF_HUB_CACHE") or Path(os.environ.get("HF_HOME") or Path.home() / ".cache/huggingface") / "hub")
    folder = Path(local_dir) if local_dir else cache_root / f"{repo_type}s--{repo.replace('/', '--')}"
    progress(stage="starting", repo=repo, total=total)
    kw: Dict[str, Any] = {"repo_id": repo, "repo_type": repo_type, "revision": revision, "allow_patterns": allow, "ignore_patterns": ignore or None}
    if local_dir:
        kw["local_dir"] = local_dir
    try:
        with SizeWatcher(lambda: folder, total):
            path = hf.snapshot_download(**kw)
    except Exception as e:
        raise _err(e, repo) from None
    return {"path": path, "repo_id": repo, "revision": revision or "main", "ignored": ignore}


def download(args: Dict[str, Any]) -> Dict[str, Any]:
    return _download(args, "model")


def dataset_download(args: Dict[str, Any]) -> Dict[str, Any]:
    return _download(args, "dataset")


OPS = {
    "search": search, "info": info, "cache": cache, "remove": remove, "token_status": token_status,
    "download": download, "dataset_search": dataset_search, "dataset_info": dataset_info,
    "dataset_download": dataset_download,
}
