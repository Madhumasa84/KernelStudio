"""``python -m kernelstudio doctor|version|capabilities``"""

import argparse
import json
import sys


def main(argv=None) -> int:
    p = argparse.ArgumentParser(prog="python -m kernelstudio")
    sub = p.add_subparsers(dest="cmd")
    d = sub.add_parser("doctor", help="check the installation and environment")
    d.add_argument("--network", action="store_true", help="also test internet reachability (connects to pypi.org:443)")
    d.add_argument("--provider", choices=["kaggle", "colab", "jupyter"])
    sub.add_parser("version")
    c = sub.add_parser("capabilities", help="print what this platform supports")
    c.add_argument("--provider", choices=["kaggle", "colab", "jupyter"])
    args = p.parse_args(argv)

    from . import __version__
    from .providers import detect_provider

    if args.cmd == "version":
        print(__version__)
        return 0
    if args.cmd == "capabilities":
        print(json.dumps(detect_provider(args.provider).capabilities(), indent=2))
        return 0
    if args.cmd == "doctor":
        from ._runtime import Runtime, find_binary

        prov = detect_provider(args.provider)
        report = prov.diagnostics(network=args.network)
        report["kernelstudio"] = __version__
        report["provider"] = prov.name
        ok = True
        try:
            report["runtime_binary"] = str(find_binary())
            import tempfile

            with tempfile.TemporaryDirectory() as t:
                rt = Runtime({"roots": [{"id": "t", "path": t, "writable": True}], "data_dir": t + "/data"})
                w = rt.start(timeout=10)
                report["runtime"] = {"version": w.get("runtime"), "protocol": w.get("protocol"), "ping": rt.request("session.ping", {}, timeout=5)}
                rt.close()
        except Exception as e:
            ok = False
            report["runtime_error"] = str(e)
        print(json.dumps(report, indent=2, default=str))
        return 0 if ok else 1
    p.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
