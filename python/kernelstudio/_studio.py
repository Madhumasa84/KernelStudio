"""The public ``Studio`` object: one runtime session plus its notebook view."""

from __future__ import annotations

import fnmatch
import os
import sys
import threading
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Union

from . import _protocol as proto
from ._runtime import Runtime, RuntimeError_
from ._version import __version__
from .providers import NotebookProvider, detect_provider

_current: Optional["Studio"] = None
_current_lock = threading.Lock()


class Studio:
    """A KernelStudio session.

    Create one with :func:`kernelstudio.launch`. The IDE is displayed in the
    notebook; the same object exposes Python helpers such as :meth:`export`
    and :meth:`restore`.
    """

    def __init__(
        self,
        provider: Optional[Union[str, NotebookProvider]] = None,
        *,
        height: Union[int, str] = 760,
        headless: bool = False,
        **options: Any,
    ) -> None:
        self.provider = provider if isinstance(provider, NotebookProvider) else detect_provider(provider, **options)
        self.height = _pixels(height)
        self.headless = headless
        self.runtime: Optional[Runtime] = None
        self.widget = None
        self.relay = None
        # launch(repo=...): the IDE offers to clone and open it.
        self.repo: Optional[str] = None
        self._session = ""
        self._lock = threading.RLock()

    # -- lifecycle -------------------------------------------------------

    def _config(self) -> dict:
        p = self.provider
        data_dir = p.data_dir()
        return {
            "roots": [{"id": r.id, "path": r.path, "writable": r.writable, "label": r.label} for r in p.workspace_roots()],
            "data_dir": str(data_dir),
            "python": sys.executable,
            "provider": {"name": p.name, "display_name": p.display_name},
            "features": {k: {"enabled": f.enabled, "reason": f.reason} for k, f in p.features().items()},
            "extra_path": [],
        }

    def start(self) -> "Studio":
        from ._widget import new_session_id

        with self._lock:
            if self.runtime and self.runtime.alive:
                return self
            self.runtime = Runtime(self._config(), on_message=self._on_runtime_message)
            self.runtime.start()
            self._session = new_session_id()
            if self.widget is not None:
                self.widget.info = self.frontend_info()
                self.widget.session = self._session
            return self

    def _on_runtime_message(self, pkt: proto.Packet) -> None:
        if self.relay is not None:
            self.relay.from_runtime(pkt)

    def frontend_info(self) -> dict:
        w = (self.runtime.welcome if self.runtime else None) or {}
        info = {
            "version": __version__,
            "runtime": w.get("runtime"),
            "protocol": proto.PROTOCOL_VERSION,
            "session": self._session,
            "alive": bool(self.runtime and self.runtime.alive),
            "welcome": w.get("info") or {},
            "capabilities": self.provider.capabilities(),
        }
        if self.repo:
            info["repo"] = self.repo
        return info

    def show(self) -> "Studio":
        """Display the IDE in the current output cell (taking over older views)."""
        if self.headless:
            raise RuntimeError("this Studio was started headless")
        from IPython.display import display

        from ._widget import IDEWidget, Relay

        self.start()
        if self.provider.name == "kaggle":
            from ._kaggle_widget import KaggleWidget

            if self.widget is not None:
                self.relay.stop()
                self.widget.close()
            self.widget = KaggleWidget(self.frontend_info(), self.height)
            self.relay = Relay(self, self.widget, pull=True, exchange=True)
            display(self.widget.box)
            return self
        if self.widget is None:
            self.provider.init_frontend()
            self.widget = IDEWidget(info=self.frontend_info(), height=self.height, session=self._session)
            self.relay = Relay(self, self.widget, pull=self.provider.name == "colab")
        elif self.relay is not None:
            self.relay.release()
            # ipykernel 7.4 sends a widget's browser messages to the subshell
            # of the request that last sent on it. After a restart from outside
            # the page (REST API, another tab) that can be a subshell the new
            # kernel does not have, and it would stay so after a page reload.
            # Sending from this cell's request points them back at the main
            # shell, as for a newly opened widget (docs/IPYKERNEL_LATENCY.md).
            self.widget.send_state("height")
        display(self.widget)
        return self

    def restart(self) -> "Studio":
        """Stop the runtime (and every process it started) and start a new one."""
        with self._lock:
            if self.runtime:
                self.runtime.close()
            self.runtime = None
            return self.start()

    def close(self) -> Optional[int]:
        """Stop terminals, agents and jobs, then the runtime. Files are kept."""
        global _current
        with self._lock:
            if self.relay is not None:
                self.relay.stop()
            code = self.runtime.close() if self.runtime else None
            if self.widget is not None:
                try:
                    self.widget.info = {**self.frontend_info(), "alive": False, "closed": True}
                except Exception:
                    pass
                if self.provider.name == "kaggle":
                    self.widget.close()
                self.widget = self.relay = None
            with _current_lock:
                if _current is self:
                    _current = None
            return code

    def __repr__(self) -> str:
        state = "running" if self.runtime and self.runtime.alive else "stopped"
        return f"<KernelStudio {__version__} on {self.provider.display_name}: {state}>"

    # -- requests --------------------------------------------------------

    def request(self, method: str, timeout: float = 300.0, **params: Any) -> Any:
        """Call a runtime method directly (see docs/PROTOCOL.md)."""
        self.start()
        return self.runtime.request(method, params, timeout=timeout)

    def frontend_status(self) -> Dict[str, Any]:
        """Whether the IDE in the notebook has connected, with message counts.

        Some frontends queue widget messages while cells execute, so
        call this in a cell run after the IDE shows "Connected".
        """
        r = self.relay
        stats = dict(r.stats) if r is not None else {}
        timing = getattr(self.widget, "timing", None)
        if timing is not None:
            # Kaggle's transport: where a frame's time goes (KaggleWidget.timing).
            stats["transport"] = timing()
        return {
            "displayed": self.widget is not None,
            "connected": bool(r is not None and r.active_view is not None and stats.get("hello")),
            **stats,
        }

    @property
    def capabilities(self) -> Dict[str, Any]:
        return self.provider.capabilities()

    def diagnostics(self, network: bool = False) -> Dict[str, Any]:
        d = self.provider.diagnostics(network=network)
        d["kernelstudio"] = __version__
        d["capabilities"] = self.capabilities
        if self.runtime:
            d["runtime"] = {"alive": self.runtime.alive, "pid": self.runtime.pid, "log_tail": self.runtime.log_tail()}
        return d

    def _ref(self, path: Union[str, Path]) -> Dict[str, str]:
        """Map a filesystem path to a ``{root, path}`` reference."""
        roots = self.provider.workspace_roots()
        p = Path(path)
        if not p.is_absolute():
            primary = next(r for r in roots if r.writable)
            return {"root": primary.id, "path": p.as_posix()}
        p = Path(os.path.abspath(p))
        for r in sorted(roots, key=lambda r: len(r.path), reverse=True):
            try:
                rel = p.relative_to(Path(r.path).resolve())
            except ValueError:
                continue
            return {"root": r.id, "path": "" if str(rel) == "." else rel.as_posix()}
        raise ValueError(f"{path} is outside the KernelStudio workspace roots: {[r.path for r in roots]}")

    # -- workspace export / restore --------------------------------------

    def export_plan(self, source: Union[str, Path] = "", dest: Optional[Union[str, Path]] = None) -> Dict[str, Any]:
        """Classify every file that an export of ``source`` would consider."""
        src = self._ref(source) if source else self._ref(".")
        params: Dict[str, Any] = {"root": src["root"], "path": src["path"] if src["path"] != "." else ""}
        if dest:
            params["dest"] = self._ref(dest)
        return self.request("workspace.plan", **params)

    def export(
        self,
        path: Union[str, Path] = "workspace.zip",
        *,
        source: Union[str, Path] = "",
        include_optional: Iterable[str] = (),
        exclude: Iterable[str] = (),
        allow_flagged: Iterable[str] = (),
        experiments: bool = True,
        settings: bool = True,
        pip_freeze: bool = True,
        overwrite: bool = False,
        dry_run: bool = False,
        quiet: bool = False,
    ) -> Dict[str, Any]:
        """Export the workspace to a zip archive with a manifest.

        Files are selected from :meth:`export_plan`: everything marked
        ``include``, plus ``optional`` files (checkpoints, large files,
        archives) matching ``include_optional`` glob patterns, plus files
        flagged as possible secrets only if listed in ``allow_flagged``.
        Credentials, keys, agent sign-in data, shell history and ``.git``
        are never exported. Set ``dry_run=True`` to review the selection.
        """
        plan = self.export_plan(source, dest=path)
        inc_opt, excl = list(include_optional), list(exclude)
        allow = set(allow_flagged)
        chosen: List[str] = []
        for f in plan["files"]:
            p, st = f["path"], f["status"]
            if any(fnmatch.fnmatch(p, g) for g in excl):
                continue
            if st == "include" or (st == "optional" and any(fnmatch.fnmatch(p, g) for g in inc_opt)) or (st == "secret" and p in allow):
                chosen.append(p)
        summary = _summarize(plan, chosen)
        if not quiet:
            print(summary)
        if dry_run:
            return {"plan": plan, "selected": chosen, "summary": summary}
        res = self.request(
            "workspace.export",
            root=plan["root"], path=plan["path"], dest=self._ref(path), files=chosen,
            allow_flagged=sorted(allow), experiments=experiments, settings=settings,
            pip_freeze=pip_freeze, overwrite=overwrite, confirm=overwrite, timeout=3600,
        )
        if not quiet:
            print(f"Wrote {res['path']} ({res['size']:,} bytes, {res['files']} files).")
            for s in res.get("skipped") or []:
                print(f"  skipped {s['path']}: {s['reason']}")
        return res

    def restore(
        self,
        path: Union[str, Path] = "workspace.zip",
        dest: Union[str, Path] = "",
        *,
        overwrite: bool = False,
        experiments: bool = True,
        settings: bool = False,
        dry_run: bool = False,
        quiet: bool = False,
    ) -> Dict[str, Any]:
        """Restore files (and optionally experiment runs and settings) from an export.

        Files that already exist with different content are reported as
        conflicts and left untouched unless ``overwrite=True``. Running
        processes and GPU memory are never part of an archive.
        """
        archive = self._ref(path)
        target = self._ref(dest) if dest else {"root": archive["root"], "path": ""}
        plan = self.request("workspace.restore_plan", archive=archive, dest=target)
        states: Dict[str, int] = {}
        for f in plan["files"]:
            states[f["state"]] = states.get(f["state"], 0) + 1
        if not quiet:
            print(f"Archive from {plan['manifest'].get('created_by')}: {len(plan['files'])} files "
                  + ", ".join(f"{n} {s}" for s, n in sorted(states.items())))
        if dry_run:
            return plan
        res = self.request(
            "workspace.restore", archive=archive, dest=target, overwrite=overwrite, confirm=overwrite,
            experiments=experiments, settings=settings, timeout=3600,
        )
        if not quiet:
            print(f"Restored {res['written']} files, {res['unchanged']} unchanged.")
            if res["conflicts"]:
                print(f"{len(res['conflicts'])} files differ and were kept (use overwrite=True to replace):")
                for c in res["conflicts"][:20]:
                    print("  ", c)
            for e in res["errors"]:
                print(f"  error {e['path']}: {e['error']}")
        return res


def _summarize(plan: Dict[str, Any], chosen: List[str]) -> str:
    by: Dict[str, List[Dict[str, Any]]] = {}
    for f in plan["files"]:
        by.setdefault(f["status"], []).append(f)
    selected = set(chosen)
    size = sum(f["size"] for f in plan["files"] if f["path"] in selected)
    lines = [f"Export selection: {len(chosen)} files, {size:,} bytes."]
    labels = {
        "blocked": "Never exported (credentials and private data)",
        "secret": "Excluded: content looks like a credential (pass allow_flagged=[...] to include)",
        "optional": "Excluded unless selected (pass include_optional=['pattern'])",
    }
    for st, label in labels.items():
        items = by.get(st, [])
        if items:
            lines.append(f"{label}: {len(items)}")
            for f in items[:10]:
                lines.append(f"    {f['path']}  ({f.get('reason', '')})")
            if len(items) > 10:
                lines.append(f"    ... and {len(items) - 10} more")
    for d in plan.get("skipped_dirs", [])[:10]:
        lines.append(f"Skipped folder {d['path']}/: {d['reason']}")
    lines.append(plan.get("notice", ""))
    return "\n".join(lines)


def _pixels(h: Union[int, str]) -> int:
    """Height in CSS pixels: an int, or a string such as "800px"."""
    try:
        v = int(str(h).strip().removesuffix("px")) if not isinstance(h, int) else h
    except ValueError:
        raise ValueError(f"height must be a number of pixels, got {h!r}") from None
    return max(360, min(4000, v))


def launch(
    provider: Optional[str] = None,
    *,
    height: Union[int, str] = 760,
    colab_paid_runtime: bool = False,
    features: Optional[Dict[str, bool]] = None,
    root: Optional[str] = None,
    new: bool = False,
    repo: Optional[str] = None,
) -> Studio:
    """Start KernelStudio and display the IDE in this notebook.

    Parameters
    ----------
    provider:
        ``"kaggle"``, ``"colab"`` or ``"jupyter"``; detected automatically.
    height:
        The IDE's height in pixels, 360 to 4000. Where the notebook shows
        less than that at a time, the IDE is as tall as what it shows, so
        that its terminal and status bar are on screen with its tabs.
    colab_paid_runtime:
        On Google Colab, confirm that you have a positive compute-unit
        balance and permission under the current terms, which enables the terminal and coding agents (see Colab's
        usage policy). Ignored elsewhere.
    features:
        Turn features off, e.g. ``{"agents": False}``.
    root:
        Workspace folder for standard Jupyter (default: current directory).
    new:
        Start a second, independent session instead of reusing the current one.
    repo:
        A Git repository to open: ``"owner/name"`` on GitHub, or a URL. The
        IDE asks before it clones it into the workspace, then shows the
        folder and its README. A folder of that name that is already there
        is shown as it is.
    """
    if repo is not None and (not isinstance(repo, str) or not repo.strip()):
        raise ValueError('repo must be "owner/name" or a Git URL')
    global _current
    with _current_lock:
        if _current is not None and not new and _current.runtime and _current.runtime.alive:
            studio = _current
        else:
            opts: Dict[str, Any] = {"features": features or {}}
            if colab_paid_runtime is True:
                opts["colab_paid_runtime"] = True
            if root:
                opts["root"] = root
            studio = Studio(provider, height=height, **opts)
            _current = studio
    studio.repo = repo.strip() if repo else None
    studio.show()
    return studio


def current(headless_ok: bool = True) -> Studio:
    """The running Studio, or a headless one for scripts."""
    global _current
    with _current_lock:
        if _current is None:
            if not headless_ok:
                raise RuntimeError("KernelStudio is not running; call kernelstudio.launch() first")
            _current = Studio(headless=True)
        studio = _current
    return studio.start()


__all__ = ["Studio", "launch", "current", "RuntimeError_"]
