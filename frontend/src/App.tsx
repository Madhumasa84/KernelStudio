import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Boundary, Resizer, Spinner } from "./components/common";
import { commands, matches } from "./lib/commands";
import { rpc, set, useStore } from "./lib/store";
import { applyTermSettings } from "./lib/terminals";
import { KERNEL_RESTARTED } from "./lib/transport";
import { AgentsPanel } from "./views/Agents";
import { BottomPanel } from "./views/BottomPanel";
import { ActivityBar, Dialog, Palette, StatusBar, Toasts } from "./views/Chrome";
import { EditorArea, runFile, runSelection } from "./views/EditorArea";
import { Explorer } from "./views/Explorer";

// Less-used panels are code-split at the module level but bundled into the
// single file (anywidget cannot load chunks); lazy() still defers their
// evaluation and first render.
const GitPanel = lazy(() => import("./views/Git").then((m) => ({ default: m.GitPanel })));
const ModelsPanel = lazy(() => import("./views/Hub").then((m) => ({ default: m.ModelsPanel })));
const DataPanel = lazy(() => import("./views/Hub").then((m) => ({ default: m.DataPanel })));
const ExperimentsPanel = lazy(() => import("./views/Experiments").then((m) => ({ default: m.ExperimentsPanel })));
const ProcessesPanel = lazy(() => import("./views/Processes").then((m) => ({ default: m.ProcessesPanel })));
const ResourcesPanel = lazy(() => import("./views/Resources").then((m) => ({ default: m.ResourcesPanel })));
const WorkspacePanel = lazy(() => import("./views/Workspace").then((m) => ({ default: m.WorkspacePanel })));
const SearchPanel = lazy(() => import("./views/Misc").then((m) => ({ default: m.SearchPanel })));
const TemplatesPanel = lazy(() => import("./views/Misc").then((m) => ({ default: m.TemplatesPanel })));
const SettingsPanel = lazy(() => import("./views/Misc").then((m) => ({ default: m.SettingsPanel })));

function Sidebar() {
  const a = useStore((s) => s.activity);
  return (
    <Suspense fallback={<Spinner />}>
      {a === "files" ? <Explorer /> : a === "search" ? <SearchPanel /> : a === "git" ? <GitPanel /> : a === "models" ? <ModelsPanel />
        : a === "data" ? <DataPanel /> : a === "experiments" ? <ExperimentsPanel /> : a === "processes" ? <ProcessesPanel />
        : a === "resources" ? <ResourcesPanel /> : a === "workspace" ? <WorkspacePanel /> : a === "templates" ? <TemplatesPanel /> : <SettingsPanel />}
    </Suspense>
  );
}

/** A reload only helps when this code runs in the notebook page itself, not
 * in a sandboxed output frame (as on Colab), where it would reload the frame. */
function canReloadPage(): boolean {
  try {
    return window.top === window;
  } catch {
    return false;
  }
}

function ReloadButton() {
  return canReloadPage()
    ? <button className="ks-btn primary" onClick={() => window.location.reload()}>Reload page</button>
    : null;
}

function notebookIsDark(): boolean {
  const b = document.body;
  if (b.dataset.jpThemeLight === "false") return true;
  if (b.dataset.jpThemeLight === "true") return false;
  const html = document.documentElement;
  if (html.getAttribute("theme") === "dark" || html.classList.contains("dark") || b.classList.contains("dark-theme")) return true;
  return window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
}

/** The IDE is never shorter than this; the stylesheet has the same figure. */
const MIN_HEIGHT = 360;
/** Room kept around the IDE in the notebook's visible area. */
const FIT_MARGIN = 16;

/**
 * The box the notebook scrolls in, when it is too short for an IDE of this
 * height: the nearest box that scrolls and has more content than it shows.
 * A box that only wraps the output grows with it and is never one.
 */
function notebookViewport(el: HTMLElement, height: number): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    if (p.clientHeight < height + FIT_MARGIN && p.scrollHeight > p.clientHeight && /auto|scroll/.test(getComputedStyle(p).overflowY)) return p;
  }
  return null;
}

export function App({ height }: { height: number }) {
  const s = useStore();
  const root = useRef<HTMLDivElement>(null);
  const [dark, setDark] = useState(notebookIsDark());
  // The height asked for, or less where the notebook shows less: the whole
  // IDE, with its terminal and status bar, can then be on screen at once.
  const [fitted, setFitted] = useState(height);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const upd = () => setDark(notebookIsDark());
    mq?.addEventListener?.("change", upd);
    const mo = new MutationObserver(upd);
    mo.observe(document.body, { attributes: true, attributeFilter: ["data-jp-theme-light", "class"] });
    return () => { mq?.removeEventListener?.("change", upd); mo.disconnect(); };
  }, []);

  const theme = s.settings.theme === "auto" ? (dark ? "dark" : "light") : s.settings.theme;
  useEffect(() => { setTimeout(applyTermSettings, 0); }, [theme]);

  useEffect(() => {
    const el = root.current;
    if (!el) return;
    let viewport: HTMLElement | null = null;
    const measure = () => {
      const narrow = el.clientWidth < 760;
      if (narrow !== useStore.getState().narrow) set(narrow ? { narrow, agentsOpen: false } : { narrow });
      // Looked for while the IDE has its full height, then kept: once the IDE
      // fits, that box may have nothing left to scroll.
      if (!viewport?.contains(el)) {
        if (viewport) ro.unobserve(viewport);
        viewport = notebookViewport(el, height);
        if (viewport) ro.observe(viewport);
      }
      setFitted(viewport ? Math.max(MIN_HEIGHT, Math.min(height, viewport.clientHeight - FIT_MARGIN)) : height);
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    // A window made smaller changes the notebook's box, not the IDE's.
    window.addEventListener("resize", measure);
    return () => { ro.disconnect(); window.removeEventListener("resize", measure); };
  }, [height]);

  useEffect(() => {
    const exit = (e: KeyboardEvent) => { if (e.key === "Escape" && useStore.getState().expanded && !useStore.getState().dialog && !useStore.getState().palette) set({ expanded: false }); };
    document.addEventListener("keydown", exit);
    return () => document.removeEventListener("keydown", exit);
  }, []);

  // Keyboard: our shortcuts first; then stop every key event from reaching
  // the notebook, whose command-mode shortcuts (e.g. "dd" deletes a cell)
  // would otherwise fire while typing in the IDE.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const ev = e.nativeEvent;
    if (!ev.defaultPrevented) {
      const inEditor = (e.target as HTMLElement).closest?.(".cm-editor");
      if (matches(ev, "Ctrl+Shift+P") || matches(ev, "F1")) { set({ palette: "commands" }); e.preventDefault(); }
      else if (inEditor && matches(ev, "Shift+Enter")) { void runSelection(); e.preventDefault(); }
      else if (matches(ev, "Ctrl+F5")) { void runFile(); e.preventDefault(); }
      else {
        for (const c of commands()) {
          if (c.keys && matches(ev, c.keys)) { void c.run(); e.preventDefault(); break; }
        }
      }
    }
    e.stopPropagation();
  };
  const stop = (e: React.SyntheticEvent) => e.stopPropagation();

  const narrow = s.narrow;
  return (
    <div ref={root} className={`ks-root ks-${theme}${s.expanded ? " ks-expanded" : ""}${narrow ? " ks-narrow" : ""}`}
      style={s.expanded ? undefined : { height: fitted }} data-lm-suppress-shortcuts="true" onKeyDown={onKeyDown} onKeyUp={stop} onKeyPress={stop}>
      {s.conn === "inactive" ? (
        <div className="ks-inactive">
          <p>KernelStudio is active in another output cell or browser tab.</p>
          <button className="ks-btn primary" onClick={() => rpc().hello(true)}>Use it here</button>
        </div>
      ) : null}
      {s.conn === "unresponsive" ? (
        <div className="ks-info-bar ks-warn-bar" role="alert">
          <span>
            No reply from the notebook kernel for 30 seconds. If a notebook cell is running, KernelStudio catches up when it
            finishes. If the notebook kernel restarted, reload the page and relaunch KernelStudio.
          </span>
          <ReloadButton />
        </div>
      ) : null}
      <div className="ks-main">
        <ActivityBar />
        {s.sidebarOpen ? (
          <>
            <aside className="ks-sidebar" style={{ width: narrow ? undefined : s.sidebarWidth }} aria-label="Side bar"><Boundary key={s.activity} area="This view"><Sidebar /></Boundary></aside>
            {!narrow ? <Resizer dir="x" value={s.sidebarWidth} min={180} max={640} onChange={(v) => set({ sidebarWidth: v })} label="Resize side bar" /> : null}
          </>
        ) : null}
        <div className="ks-center-col">
          <main className="ks-editor-col" aria-label="Editor"><Boundary area="The editor"><EditorArea /></Boundary></main>
          {s.panelOpen ? (
            <>
              <Resizer dir="y" value={s.panelHeight} min={80} max={900} invert onChange={(v) => set({ panelHeight: v })} label="Resize terminal panel" />
              <section className="ks-panel" style={{ height: s.panelHeight }} aria-label="Terminal and output"><Boundary area="The terminal panel"><BottomPanel /></Boundary></section>
            </>
          ) : null}
        </div>
        {s.agentsOpen ? (
          <>
            {!narrow ? <Resizer dir="x" value={s.agentsWidth} min={240} max={640} invert onChange={(v) => set({ agentsWidth: v })} label="Resize agents panel" /> : null}
            <aside className="ks-right" style={{ width: narrow ? undefined : s.agentsWidth }} aria-label="Coding agents"><Boundary area="The agents panel"><AgentsPanel /></Boundary></aside>
          </>
        ) : null}
      </div>
      <StatusBar />
      <Palette />
      <Dialog />
      <Toasts />
      {s.conn === "closed" ? (
        <div className="ks-overlay">
          <div className="ks-dialog" role="alertdialog" aria-modal="true">
            <h2>The KernelStudio runtime stopped</h2>
            <p>The notebook kernel may have restarted, or the runtime exited. Files you saved are safe; terminals and running programs have ended.</p>
            <p className="ks-dim">
              If only the runtime stopped, restart it below. If the notebook kernel restarted, run <code>kernelstudio.launch()</code> again
              in a cell; if the new IDE does not connect, reload the page first.
            </p>
            <div className="ks-dialog-actions"><button className="ks-btn primary" onClick={() => rpc().control("restart")}>Restart runtime</button></div>
          </div>
        </div>
      ) : null}
      {s.conn === "stale" ? (
        <div className="ks-overlay">
          <div className="ks-dialog" role="alertdialog" aria-modal="true">
            <h2>Notebook kernel restarted</h2>
            <p><strong>{KERNEL_RESTARTED}</strong></p>
            <p>
              The kernel was restarted without this page (for example from another tab or through the Jupyter server), so the page
              can no longer send widget messages to it. Files you saved are safe; terminals and programs from the old kernel have ended.
            </p>
            {canReloadPage()
              ? <p className="ks-dim">After the reload, run the cell with <code>kernelstudio.launch()</code> again.</p>
              : <p className="ks-dim">Reload this browser tab, then run the cell with <code>kernelstudio.launch()</code> again.</p>}
            <div className="ks-dialog-actions"><ReloadButton /></div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
