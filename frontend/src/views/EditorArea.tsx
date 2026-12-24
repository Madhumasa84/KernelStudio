import { MergeView } from "@codemirror/merge";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Empty, ErrorBox, Icon, IconButton, Spinner, useAsync } from "../components/common";
import { LANG_LABEL, compartments, fontTheme, langOf, readOnlyExtensions } from "../lib/editor";
import { MIME, bufferChanged, buffers, closeTab, compareWithDisk, extOf, isTabular, openFile, pendingLine, readAll, reload, save } from "../lib/files";
import { feature, fmtBytes, get, rpc, set, showError, useStore, type Tab } from "../lib/store";
import { createTerminal } from "../lib/terminals";
import { LineChart } from "./charts";
import { Welcome } from "./Welcome";

// ---------------------------------------------------------------- tabs

export function EditorArea() {
  const tabs = useStore((s) => s.tabs);
  const active = useStore((s) => s.activeTab);
  const tab = tabs.find((t) => t.key === active) ?? null;
  return (
    <div className="ks-editor-area">
      <div className="ks-tabs" role="tablist" aria-label="Open editors">
        {tabs.map((t) => (
          <div key={t.key} role="tab" aria-selected={t.key === active} tabIndex={t.key === active ? 0 : -1}
            className={`ks-tab${t.key === active ? " active" : ""}${t.dirty ? " dirty" : ""}${t.conflict ? " conflict" : ""}`}
            title={t.path ?? t.title}
            onClick={() => set({ activeTab: t.key })}
            onAuxClick={(e) => e.button === 1 && closeTab(t.key)}
            onKeyDown={(e) => {
              if (e.key === "Enter") set({ activeTab: t.key });
            }}>
            <span className="ks-tab-title">{t.title}</span>
            {t.readOnly ? <span className="ks-badge">ro</span> : null}
            <button className="ks-tab-close" aria-label={t.dirty ? `${t.title} (unsaved) — close` : `Close ${t.title}`}
              onClick={(e) => { e.stopPropagation(); void closeTab(t.key); }}>
              <span className="dot" aria-hidden />
              <Icon name="close" size={12} />
            </button>
          </div>
        ))}
      </div>
      <div className="ks-editor-body">
        {!tab ? <Empty>Open a file from the explorer, or press Ctrl+P to find one.</Empty> : <TabContent tab={tab} />}
      </div>
    </div>
  );
}

function TabContent({ tab }: { tab: Tab }) {
  switch (tab.kind) {
    case "welcome": return <Welcome />;
    case "file": return <FileEditor tab={tab} />;
    case "diff": return <DiffView tab={tab} />;
    case "image": case "video": return <MediaView key={tab.key} tab={tab} />;
    case "table": return <TableView root={tab.root!} path={tab.path!} />;
    case "markdown": return <MarkdownView tab={tab} />;
    case "chart": return <ChartView tab={tab} />;
    default: return <Empty>{tab.data?.message ?? "Nothing to show."}</Empty>;
  }
}

// ---------------------------------------------------------------- code editor

let view: EditorView | null = null;
let viewKey: string | null = null;

export function activeEditor(): { view: EditorView; key: string } | null {
  return view && viewKey ? { view, key: viewKey } : null;
}

function FileEditor({ tab }: { tab: Tab }) {
  const host = useRef<HTMLDivElement>(null);
  const settings = useStore((s) => s.settings);
  const [preview, setPreview] = useState(false);
  const b = buffers.get(tab.key);
  const lang = langOf(tab.path ?? "");

  // Layout effect: the view switches to a replaced buffer state in the same
  // commit, before any user transaction can reach the stale state.
  useLayoutEffect(() => {
    if (!host.current || !b) return;
    if (!view) {
      view = new EditorView({
        parent: host.current,
        state: b.state,
        dispatch: (tr) => {
          view!.update([tr]);
          if (viewKey) {
            if (tr.docChanged) bufferChanged(viewKey, view!.state);
            else {
              const buf = buffers.get(viewKey);
              if (buf) buf.state = view!.state;
            }
          }
          if (tr.selection || tr.docChanged) {
            const pos = view!.state.selection.main.head;
            const line = view!.state.doc.lineAt(pos);
            set({ cursor: { line: line.number, col: pos - line.from + 1 } });
          }
        },
      });
    } else if (view.dom.parentElement !== host.current) {
      host.current.appendChild(view.dom);
    }
    viewKey = tab.key;
    view.setState(b.state);
    const line = pendingLine.get(tab.key);
    if (line) {
      pendingLine.delete(tab.key);
      const l = view.state.doc.line(Math.min(line, view.state.doc.lines));
      view.dispatch({ selection: EditorSelection.cursor(l.from), effects: EditorView.scrollIntoView(l.from, { y: "center" }) });
    }
    view.focus();
    // No write-back on cleanup: dispatch() already mirrors every transaction
    // into the buffer, and a write-back here would clobber a buffer that was
    // just reloaded from disk (reload changes tab.data, re-running this).
  }, [tab.key, tab.data, b]);

  // Apply editor settings to the current view.
  useEffect(() => {
    if (!view || viewKey !== tab.key) return;
    view.dispatch({
      effects: [
        compartments.fontSize.reconfigure(fontTheme(settings.editorFontSize)),
        compartments.wrap.reconfigure(settings.wordWrap ? EditorView.lineWrapping : []),
      ],
    });
  }, [settings.editorFontSize, settings.wordWrap, tab.key]);

  if (!b) return <Empty>This file is no longer open.</Empty>;
  const runnable = ["python", "bash", "javascript"].includes(lang) || /\.(rb|r|jl)$/i.test(tab.path ?? "");
  const canRun = feature("terminal").enabled && runnable && b.revision != null;

  return (
    <div className="ks-file-editor">
      <div className="ks-editor-toolbar">
        <span className="ks-breadcrumb" title={`${tab.root}:${tab.path}`}>{tab.path}</span>
        <span className="ks-spacer" />
        {lang === "markdown" ? <button className="ks-btn small" onClick={() => setPreview(!preview)}>{preview ? "Edit" : "Preview"}</button> : null}
        {canRun ? <button className="ks-btn small" onClick={() => runFile(tab)} title="Run file (Ctrl+F5)"><Icon name="play" size={12} /> Run</button> : null}
        {canRun ? <button className="ks-btn small" onClick={() => runSelection()} title="Run selection (Shift+Enter)">Run selection</button> : null}
        {!b.readOnly ? <button className="ks-btn small" onClick={() => save(tab.key)} disabled={!tab.dirty} title="Save (Ctrl+S)">Save</button> : null}
      </div>
      {tab.conflict ? (
        <div className="ks-conflict" role="alert">
          <Icon name="warn" />
          <span>{tab.conflict} Your edits have not been written.</span>
          <button className="ks-btn small" onClick={() => compareWithDisk(tab.key)}>Compare</button>
          <button className="ks-btn small" onClick={() => reload(tab.key)}>Reload from disk</button>
          <button className="ks-btn small danger" onClick={() => save(tab.key, { force: true })}>Overwrite with mine</button>
        </div>
      ) : null}
      {b.readOnly ? <div className="ks-info-bar">This location is read-only (for example an attached dataset). Copy the file to your working folder to edit it.</div> : null}
      <div className="ks-cm-host" ref={host} hidden={preview} />
      {preview ? <Markdown text={b.state.doc.toString()} /> : null}
    </div>
  );
}

export async function runFile(tab?: Tab) {
  const t = tab ?? get().tabs.find((x) => x.key === get().activeTab);
  if (!t || t.kind !== "file" || !t.root || !t.path) return;
  if (t.dirty && !(await save(t.key))) return;
  await createTerminal({ kind: "run", file: { root: t.root, path: t.path } });
}

const SNIPPET_EXT: Record<string, string> = { python: "py", bash: "sh", javascript: "js" };

export async function runSelection() {
  const ed = activeEditor();
  if (!ed) return;
  const b = buffers.get(ed.key);
  if (!b) return;
  const sel = ed.view.state.selection.main;
  const text = sel.empty ? ed.view.state.doc.lineAt(sel.head).text : ed.view.state.sliceDoc(sel.from, sel.to);
  if (!text.trim()) return;
  const ext = SNIPPET_EXT[langOf(b.path)];
  if (!ext) return showError(new Error("Run selection supports Python, shell and JavaScript files."));
  const dir = b.path.includes("/") ? b.path.slice(0, b.path.lastIndexOf("/")) : "";
  await createTerminal({ kind: "snippet", code: text, lang: ext, cwd: { root: b.root, path: dir } });
}

export function editorLanguage(): string | null {
  const t = get().tabs.find((x) => x.key === get().activeTab);
  return t?.kind === "file" && t.path ? LANG_LABEL[langOf(t.path)] : null;
}

// ---------------------------------------------------------------- diff

function DiffView({ tab }: { tab: Tab }) {
  const host = useRef<HTMLDivElement>(null);
  const fontSize = useStore((s) => s.settings.editorFontSize);
  useEffect(() => {
    if (!host.current) return;
    const ext = readOnlyExtensions(tab.path ?? "", fontSize);
    const mv = new MergeView({
      a: { doc: tab.data.left, extensions: ext },
      b: { doc: tab.data.right, extensions: ext },
      parent: host.current,
      collapseUnchanged: { margin: 3, minSize: 6 },
      gutter: true,
    });
    return () => mv.destroy();
  }, [tab.key, tab.data, fontSize]);
  return (
    <div className="ks-diff">
      <div className="ks-diff-labels"><span>{tab.data.leftLabel}</span><span>{tab.data.rightLabel}</span></div>
      <div className="ks-diff-host" ref={host} />
    </div>
  );
}

// ---------------------------------------------------------------- media

const MEDIA_LIMIT = { image: 50 * 1024 * 1024, video: 300 * 1024 * 1024 };

function MediaView({ tab }: { tab: Tab }) {
  const kind = tab.kind as "image" | "video";
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [size, setSize] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    let u: string | null = null;
    setUrl(null);
    setError(null);
    readAll(tab.root!, tab.path!, MEDIA_LIMIT[kind]).then(
      (data) => {
        if (!live) return;
        setSize(data.byteLength);
        // Rendered through <img>/<video> from a blob: URL. SVG inside <img>
        // cannot run scripts or load external resources.
        u = URL.createObjectURL(new Blob([data as BlobPart], { type: MIME[extOf(tab.path!)] ?? "application/octet-stream" }));
        setUrl(u);
      },
      (e) => live && setError(e),
    );
    return () => {
      live = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [tab.root, tab.path, kind]);
  if (error) return <ErrorBox error={error} />;
  if (!url) return <div className="ks-center"><Spinner /></div>;
  return (
    <div className="ks-media">
      <div className="ks-editor-toolbar"><span className="ks-breadcrumb">{tab.path}</span><span className="ks-spacer" /><span className="ks-dim">{fmtBytes(size)}</span></div>
      <div className="ks-media-body">
        {kind === "image" ? <img src={url} alt={tab.title} /> : <video src={url} controls preload="metadata" />}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- table

export function TableView({ root, path }: { root: string; path: string }) {
  const { data, error, loading, reload: again } = useAsync(() => rpc().call("data.preview", { root, path, limit: 200 }, undefined, 180_000), [root, path]);
  const [showStats, setShowStats] = useState(true);
  if (loading) return <div className="ks-center"><Spinner label="Reading sample" /></div>;
  if (error) return <ErrorBox error={error} onRetry={again} />;
  const cols: any[] = data.columns ?? [];
  return (
    <div className="ks-table-view">
      <div className="ks-editor-toolbar">
        <span className="ks-breadcrumb">{path}</span>
        <span className="ks-spacer" />
        <span className="ks-dim">
          {data.total_rows != null ? `${data.total_rows.toLocaleString()} rows · ` : ""}showing {data.rows?.length ?? 0}
          {data.complete === false ? " · statistics from a sample" : ""}
        </span>
        <button className="ks-btn small" onClick={() => setShowStats(!showStats)}>{showStats ? "Hide" : "Show"} schema</button>
        {isTabular(path) && !/parquet|pq$/.test(path) ? <button className="ks-btn small" onClick={() => openFile(root, path, { as: "file" })}>Open as text</button> : null}
      </div>
      {showStats ? (
        <div className="ks-table-scroll small">
          <table className="ks-table">
            <thead><tr><th>Column</th><th>Type</th><th>Nulls</th><th>Min</th><th>Max</th><th>Mean</th><th>Distinct</th></tr></thead>
            <tbody>
              {cols.map((c) => (
                <tr key={c.name}><td>{c.name}</td><td>{c.type}</td><td>{c.nulls ?? "–"}</td><td>{fmtCell(c.min)}</td><td>{fmtCell(c.max)}</td>
                  <td>{c.mean != null ? Number(c.mean).toPrecision(4) : "–"}</td><td>{c.distinct ?? (c.distinct === null ? "1000+" : "–")}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <div className="ks-table-scroll">
        <table className="ks-table">
          <thead><tr><th>#</th>{cols.map((c) => <th key={c.name}>{c.name}</th>)}</tr></thead>
          <tbody>
            {(data.rows ?? []).map((r: any[], i: number) => (
              <tr key={i}><td className="ks-dim">{i + 1}</td>{r.map((v, j) => <td key={j}>{fmtCell(v)}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function fmtCell(v: unknown): string {
  if (v == null) return "";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
}

// ---------------------------------------------------------------- markdown

const ALLOWED_URI = /^(?:https?:|mailto:|#|blob:|data:image\/(?:png|jpe?g|gif|webp);)/i;

export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => {
    const raw = marked.parse(text.slice(0, 2_000_000), { async: false, gfm: true }) as string;
    // Untrusted content: sanitize, drop remote images (no tracking pixels).
    const clean = DOMPurify.sanitize(raw, { ALLOWED_URI_REGEXP: ALLOWED_URI, FORBID_TAGS: ["style", "form", "input", "iframe"], FORBID_ATTR: ["style"] });
    const doc = new DOMParser().parseFromString(clean, "text/html");
    doc.querySelectorAll("img").forEach((img) => {
      if (!/^(blob:|data:)/i.test(img.getAttribute("src") ?? "")) img.replaceWith(doc.createTextNode(`[image: ${img.getAttribute("alt") ?? ""}]`));
    });
    doc.querySelectorAll("a").forEach((a) => {
      a.setAttribute("target", "_blank");
      a.setAttribute("rel", "noopener noreferrer nofollow");
    });
    return doc.body.innerHTML;
  }, [text]);
  return <div className="ks-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}

function MarkdownView({ tab }: { tab: Tab }) {
  return <div className="ks-scroll"><Markdown text={tab.data?.text ?? ""} /></div>;
}

// ---------------------------------------------------------------- charts

function ChartView({ tab }: { tab: Tab }) {
  const { runIds, keys } = tab.data as { runIds: string[]; keys: string[] };
  const { data, error, loading, reload: again } = useAsync(() => rpc().call("exp.metrics", { run_ids: runIds, keys, max_points: 1000 }), [tab.key]);
  if (loading) return <div className="ks-center"><Spinner /></div>;
  if (error) return <ErrorBox error={error} onRetry={again} />;
  const byKey = new Map<string, any[]>();
  for (const s of data.series) {
    if (!byKey.has(s.key)) byKey.set(s.key, []);
    byKey.get(s.key)!.push(s);
  }
  const names: Record<string, string> = tab.data.names ?? {};
  return (
    <div className="ks-scroll ks-charts">
      <div className="ks-editor-toolbar"><span className="ks-breadcrumb">{tab.title}</span><span className="ks-spacer" /><IconButton icon="refresh" label="Refresh" onClick={again} /></div>
      {[...byKey.entries()].map(([key, series]) => (
        <figure key={key} className="ks-chart-card">
          <figcaption>{key}</figcaption>
          <LineChart height={220} series={series.map((s) => ({ label: names[s.run_id] ?? s.run_id.slice(0, 8), x: s.steps, y: s.values }))} />
        </figure>
      ))}
      {!byKey.size ? <Empty>No metrics logged for these runs yet.</Empty> : null}
    </div>
  );
}
