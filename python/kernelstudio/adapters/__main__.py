from __future__ import annotations

import json
import sys
import traceback

from . import AdapterError, emit

MAX_INPUT = 1 << 20


def main(argv) -> int:
    if len(argv) != 2:
        emit({"type": "error", "code": "bad_request", "message": "usage: python -m kernelstudio.adapters <adapter> <op>"})
        return 2
    adapter, op = argv
    from . import data, hub, kaggle

    table = {"hub": hub.OPS, "kaggle": kaggle.OPS, "data": data.OPS}
    fn = table.get(adapter, {}).get(op)
    if fn is None:
        emit({"type": "error", "code": "bad_request", "message": f"unknown adapter operation {adapter}.{op}"})
        return 2
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(raw) > MAX_INPUT:
        emit({"type": "error", "code": "bad_request", "message": "arguments too large"})
        return 2
    try:
        args = json.loads(raw or b"{}")
        if not isinstance(args, dict):
            raise ValueError("arguments must be a JSON object")
        emit({"type": "result", "data": fn(args)})
        return 0
    except AdapterError as e:
        emit({"type": "error", "code": e.code, "message": e.message, "hint": e.hint})
        return 1
    except Exception as e:  # report, never crash silently
        traceback.print_exc(file=sys.stderr)
        emit({"type": "error", "code": "failed", "message": f"{type(e).__name__}: {e}"})
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
