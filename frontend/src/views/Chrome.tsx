// App chrome: activity bar, status bar, command palette, dialogs, toasts.

import { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "../components/common";
import { commands, fuzzy } from "../lib/commands";
import { openFile } from "../lib/files";
import { useRes } from "../lib/resources";
import { problemCounts } from "../lib/problems";
import { feature, fmtBytes, primaryRoot, rpc, set, useStore, type Activity } from "../lib/store";
import { editorLanguage } from "./EditorArea";

const ACTIVITIES: [Activity, string, string][] = [
  ["files", "files", "Explorer"],
  ["search", "search", "Search"],
  ["git", "git", "Source control"],
  ["models", "models", "Models"],
  ["data", "data", "Datasets"],
  ["experiments", "experiments", "Experiments"],
  ["processes", "processes", "Processes"],
  ["resources", "resources", "Resources"],
  ["workspace", "workspace", "Save & restore"],
  ["templates", "templates", "Templates"],
];

export function ActivityBar() {
  const activity = useStore((s) => s.activity);
  const open = useStore((s) => s.sidebarOpen);
  const agentsOpen = useStore((s) => s.agentsOpen);
  const agents = feature("agents");
  const pick = (a: Activity) => set((s) => (s.activity === a && s.sidebarOpen ? { sidebarOpen: false } : { activity: a, sidebarOpen: true }));
  return (
    <nav className="ks-activity" aria-label="Views">
      {ACTIVITIES.map(([id, icon, label]) => (
        <button key={id} className={activity === id && open ? "active" : ""} title={label} aria-label={label} aria-pressed={activity === id && open} onClick={() => pick(id)}>
          <Icon name={icon} size={20} />
        </button>
      ))}
      <span className="ks-spacer" />
      <button className={agentsOpen ? "active" : ""} title={agents.reason ?? "Coding agents"} aria-label="Coding agents" aria-pressed={agentsOpen} disabled={!agents.enabled} onClick={() => set({ agentsOpen: !agentsOpen })}>
        <Icon name="agents" size={20} />
      </button>
      <button className={activity === "settings" && open ? "active" : ""} title="Settings" aria-label="Settings" onClick={() => pick("settings")}>
        <Icon name="settings" size={20} />
      </button>
    </nav>
  );
}

const CONN_TEXT: Record<string, string> = {
  connecting: "Connecting…",
  connected: "Connected",
  waiting: "Waiting for the kernel (a notebook cell is running)",
  unresponsive: "No reply from the notebook kernel",
  stale: "Notebook kernel restarted: reload the page",
  inactive: "Shown in another output cell",
  closed: "Runtime stopped",
};

export function StatusBar() {
  const conn = useStore((s) => s.conn);
  const info = useStore((s) => s.info);
  const branch = useStore((s) => s.branch);
  const cursor = useStore((s) => s.cursor);
  const activeTab = useStore((s) => s.activeTab);
  const expanded = useStore((s) => s.expanded);
  const latest = useRes((s) => s.latest);
  const found = problemCounts(useStore((s) => s.problems));
  const lang = useMemo(() => editorLanguage(), [activeTab]); // eslint-disable-line react-hooks/exhaustive-deps
  const gpu = latest?.gpu?.available ? latest.gpu.devices?.[0] : null;
  return (
    <footer className={`ks-status conn-${conn}`} role="status" aria-live="polite">
      <span className="ks-status-item" title={CONN_TEXT[conn]}>
        <span className={`ks-status-dot ${conn === "connected" ? "ok" : conn === "waiting" || conn === "connecting" || conn === "unresponsive" ? "warn" : "off"}`} />
        {conn === "connected" ? info?.capabilities?.display_name ?? "KernelStudio" : CONN_TEXT[conn]}
      </span>
      {branch ? <button className="ks-status-item" onClick={() => set({ activity: "git", sidebarOpen: true })}><Icon name="branch" size={12} /> {branch}</button> : null}
      <span className="ks-spacer" />
      {latest ? (
        <button className="ks-status-item" onClick={() => set({ activity: "resources", sidebarOpen: true })} title="Open resource dashboard">
          CPU {latest.cpu?.percent ?? "–"}% · RAM {fmtBytes(latest.memory?.used)}/{fmtBytes(latest.memory?.limit)}
          {gpu ? ` · GPU ${gpu.utilization ?? "–"}% ${fmtBytes(gpu.memory_used)}` : " · CPU only"}
        </button>
      ) : null}
      {found.errors + found.warnings ? (
        <button className="ks-status-item" onClick={() => set({ panelOpen: true, bottomTab: "problems" })} title="Show problems (Ctrl+Shift+M)"
          aria-label={`${found.errors} errors, ${found.warnings} warnings: show problems`}>
          <Icon name="error" size={12} /> {found.errors} <Icon name="warn" size={12} /> {found.warnings}
        </button>
      ) : null}
      {cursor && lang ? <span className="ks-status-item">Ln {cursor.line}, Col {cursor.col}</span> : null}
      {lang ? <span className="ks-status-item">{lang}</span> : null}
      <button className="ks-status-item" onClick={() => set({ expanded: !expanded })} title={expanded ? "Exit expanded mode" : "Expanded mode"} aria-label={expanded ? "Exit expanded mode" : "Expanded mode"}>
        <Icon name={expanded ? "collapse" : "expand"} size={12} />
      </button>
    </footer>
  );
}

export function Palette() {
  const mode = useStore((s) => s.palette);
  const [q, setQ] = useState("");
  const [idx, setIdx] = useState(0);
  const [files, setFiles] = useState<{ root: string; path: string }[]>([]);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setQ("");
    setIdx(0);
    setFiles([]);
    setTimeout(() => input.current?.focus(), 0);
  }, [mode]);

  useEffect(() => {
    if (mode !== "files" || !q) return;
    const t = setTimeout(async () => {
      try {
        const root = primaryRoot();
        const r = await rpc().call("fs.search", { root, path: "", query: q, content: false, max_results: 200 });
        setFiles(r.results.filter((x: any) => x.kind === "file").map((x: any) => ({ root, path: x.path })));
      } catch {
        setFiles([]);
      }
    }, 150);
    return () => clearTimeout(t);
  }, [q, mode]);

  if (!mode) return null;
  const close = () => set({ palette: null });
  const items: { label: string; hint?: string; run: () => void }[] = mode === "commands"
    ? commands().map((c) => ({ c, s: fuzzy(q, c.title) })).filter((x) => x.s >= 0).sort((a, b) => b.s - a.s).map(({ c }) => ({ label: c.title, hint: c.keys, run: () => void c.run() }))
    : files.map((f) => ({ f, s: fuzzy(q, f.path) })).sort((a, b) => b.s - a.s).slice(0, 50).map(({ f }) => ({ label: f.path, run: () => void openFile(f.root, f.path) }));

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") close();
    else if (e.key === "ArrowDown") setIdx((i) => Math.min(items.length - 1, i + 1));
    else if (e.key === "ArrowUp") setIdx((i) => Math.max(0, i - 1));
    else if (e.key === "Enter" && items[idx]) { close(); items[idx].run(); }
    else return;
    e.preventDefault();
  };

  return (
    <div className="ks-overlay" onMouseDown={close}>
      <div className="ks-palette" role="dialog" aria-modal="true" aria-label={mode === "commands" ? "Command palette" : "Go to file"} onMouseDown={(e) => e.stopPropagation()}>
        <input ref={input} value={q} onChange={(e) => { setQ(e.target.value); setIdx(0); }} onKeyDown={onKey}
          placeholder={mode === "commands" ? "Type a command" : "Type part of a file name"} aria-label="Search" role="combobox" aria-expanded aria-controls="ks-palette-list" />
        <ul id="ks-palette-list" role="listbox">
          {items.slice(0, 100).map((it, i) => (
            <li key={`${it.label}-${i}`} role="option" aria-selected={i === idx} className={i === idx ? "active" : ""}
              onMouseEnter={() => setIdx(i)} onClick={() => { close(); it.run(); }}>
              <span className="ks-ellipsis">{it.label}</span>{it.hint ? <kbd>{it.hint}</kbd> : null}
            </li>
          ))}
          {!items.length ? <li className="ks-dim">{mode === "files" && !q ? "Type to search files" : "No matches"}</li> : null}
        </ul>
      </div>
    </div>
  );
}

export function Dialog() {
  const d = useStore((s) => s.dialog);
  const [value, setValue] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const ok = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!d) return;
    setValue(d.value ?? "");
    setTimeout(() => (d.kind === "prompt" ? input.current?.select() : ok.current?.focus()), 0);
  }, [d]);
  if (!d) return null;
  const done = (v: string | boolean | null) => {
    set({ dialog: null });
    d.resolve(v);
  };
  return (
    <div className="ks-overlay" onMouseDown={() => done(null)}>
      <form className="ks-dialog" role="alertdialog" aria-modal="true" aria-labelledby="ks-dialog-title" onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => { e.preventDefault(); done(d.kind === "prompt" ? value : true); }}
        onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); done(null); } }}>
        <h2 id="ks-dialog-title">{d.title}</h2>
        {d.body ? <p className="ks-pre">{d.body}</p> : null}
        {d.kind === "prompt" ? <input ref={input} value={value} placeholder={d.placeholder} onChange={(e) => setValue(e.target.value)} aria-label={d.title} /> : null}
        <div className="ks-dialog-actions">
          <button type="button" className="ks-btn" onClick={() => done(null)}>Cancel</button>
          <button ref={ok} type="submit" className={`ks-btn ${d.danger ? "danger" : "primary"}`} disabled={d.kind === "prompt" && !value.trim()}>{d.confirmLabel ?? "OK"}</button>
        </div>
      </form>
    </div>
  );
}

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  return (
    <div className="ks-toasts" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className={`ks-toast ${t.level}`} role={t.level === "error" ? "alert" : "status"}>
          <Icon name={t.level === "error" ? "warn" : t.level === "success" ? "check" : "info"} />
          <span className="ks-pre">{t.text}</span>
          <button aria-label="Dismiss" onClick={() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== t.id) }))}><Icon name="close" size={12} /></button>
        </div>
      ))}
    </div>
  );
}
