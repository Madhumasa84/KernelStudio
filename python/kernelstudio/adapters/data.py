"""Dataset previews that need Python libraries: Parquet (pyarrow) and
Hugging Face datasets (the public dataset viewer API, which runs no code
locally)."""

from __future__ import annotations

import json
import math
import urllib.parse
import urllib.request
from typing import Any, Dict

from . import AdapterError, require

MAX_ROWS = 500
MAX_COLS = 200
MAX_CELL = 500
VIEWER = "https://datasets-server.huggingface.co"


def _cell(v: Any) -> Any:
    if v is None or isinstance(v, (bool, int)):
        return v
    if isinstance(v, float):
        return v if math.isfinite(v) else str(v)
    s = v if isinstance(v, str) else (f"<{len(v)} bytes>" if isinstance(v, (bytes, bytearray)) else json.dumps(v, default=str))
    return s if len(s) <= MAX_CELL else s[:MAX_CELL] + "…"


def parquet_preview(args: Dict[str, Any]) -> Dict[str, Any]:
    pq = require("pyarrow.parquet", "pyarrow", "data")
    path = args.get("file_path")
    if not isinstance(path, str):
        raise AdapterError("bad_request", "file_path is required")
    limit = max(1, min(int(args.get("limit") or 100), MAX_ROWS))
    f = pq.ParquetFile(path)
    md = f.metadata
    schema = f.schema_arrow
    names = schema.names[:MAX_COLS]
    stats: Dict[str, Dict[str, Any]] = {n: {"nulls": 0, "min": None, "max": None} for n in names}
    complete = True
    for rg in range(min(md.num_row_groups, 100)):
        g = md.row_group(rg)
        for ci in range(min(g.num_columns, len(names))):
            col = g.column(ci)
            name = col.path_in_schema
            if name not in stats or col.statistics is None:
                complete = False
                continue
            s = col.statistics
            st = stats[name]
            if s.null_count is not None:
                st["nulls"] += s.null_count
            if s.has_min_max:
                try:
                    st["min"] = s.min if st["min"] is None else min(st["min"], s.min)
                    st["max"] = s.max if st["max"] is None else max(st["max"], s.max)
                except TypeError:
                    pass
    if md.num_row_groups > 100:
        complete = False
    rows = []
    batch = next(f.iter_batches(batch_size=limit, columns=names), None)
    if batch is not None:
        for rec in batch.to_pylist()[:limit]:
            rows.append([_cell(rec.get(n)) for n in names])
    columns = [
        {"name": n, "type": str(schema.field(n).type), "nulls": stats[n]["nulls"],
         "min": _cell(stats[n]["min"]), "max": _cell(stats[n]["max"]), "count": md.num_rows}
        for n in names
    ]
    return {"columns": columns, "rows": rows, "total_rows": md.num_rows, "sampled_rows": len(rows),
            "row_groups": md.num_row_groups, "complete": complete, "stats_from": "parquet metadata"}


def _get(path: str, params: Dict[str, Any]) -> Any:
    url = f"{VIEWER}/{path}?{urllib.parse.urlencode(params)}"
    headers = {"User-Agent": "kernelstudio"}
    try:
        hf = __import__("huggingface_hub")
        tok = hf.get_token() if hasattr(hf, "get_token") else None
        if tok:
            headers["Authorization"] = f"Bearer {tok}"
    except ImportError:
        pass
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read(16 << 20))
    except urllib.error.HTTPError as e:
        body = e.read(4096).decode(errors="replace")
        if e.code in (401, 403):
            raise AdapterError("auth_required", f"{params.get('dataset')} needs authentication or accepted terms",
                               "Accept the dataset's conditions on huggingface.co and sign in with huggingface-cli login.") from None
        raise AdapterError("failed", f"dataset viewer error {e.code}: {body[:200]}") from None
    except OSError as e:
        raise AdapterError("failed", f"cannot reach the Hugging Face dataset viewer: {e}", "Check that internet access is enabled.") from None


def hf_preview(args: Dict[str, Any]) -> Dict[str, Any]:
    ds = str(args.get("repo_id") or "")
    if not ds:
        raise AdapterError("bad_request", "repo_id is required")
    config, split = args.get("config"), args.get("split")
    splits = _get("splits", {"dataset": ds}).get("splits", [])
    if not config or not split:
        if not splits:
            raise AdapterError("not_found", f"no preview is available for {ds}")
        config, split = config or splits[0]["config"], split or splits[0]["split"]
    first = _get("first-rows", {"dataset": ds, "config": config, "split": split})
    feats = first.get("features", [])[:MAX_COLS]
    names = [f["name"] for f in feats]
    rows = [[_cell(r.get("row", {}).get(n)) for n in names] for r in first.get("rows", [])[:MAX_ROWS]]
    return {
        "columns": [{"name": f["name"], "type": json.dumps(f.get("type"))[:200]} for f in feats],
        "rows": rows, "sampled_rows": len(rows), "config": config, "split": split,
        "splits": [{"config": s["config"], "split": s["split"]} for s in splits][:100],
        "complete": False, "stats_from": "Hugging Face dataset viewer (first rows)",
    }


OPS = {"parquet_preview": parquet_preview, "hf_preview": hf_preview}
