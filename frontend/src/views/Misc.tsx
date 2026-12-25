// Smaller sidebar panels: search, templates, settings.

import { useState } from "react";
import { Empty, ErrorBox, PanelHeader, Spinner, useAsync } from "../components/common";
import { openFile } from "../lib/files";
import { DEFAULT_SETTINGS, primaryRoot, prompt, roots, rpc, showError, storeSettings, toast, updateSettings, useStore, type Settings } from "../lib/store";
import { applyTermSettings } from "../lib/terminals";

// ---------------------------------------------------------------- search

export function SearchPanel() {
  const rs = roots();
  const [root, setRoot] = useState(primaryRoot());
  const [q, setQ] = useState("");
  const [content, setContent] = useState(true);
  const [regex, setRegex] = useState(false);
  const [cs, setCs] = useState(false);
  const [res, setRes] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  const run = async (e?: React.FormEvent) => {
    e?.preventDefault();
    if (!q) return;
    setLoading(true); setError(null);
    try { setRes(await rpc().call("fs.search", { root, path: "", query: q, content, regex, case_sensitive: cs }, undefined, 60_000)); }
    catch (err) { setError(err); setRes(null); } finally { setLoading(false); }
  };

  return (
    <div className="ks-search">
      <PanelHeader title="Search" />
      <form className="ks-form ks-pad" onSubmit={run}>
        <input aria-label="Search text" placeholder={content ? "Text in files" : "File name"} value={q} onChange={(e) => setQ(e.target.value)} autoFocus />
        <div className="ks-form-row">
          <select aria-label="Location" value={root} onChange={(e) => setRoot(e.target.value)}>{rs.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select>
          <label className="ks-check" title="Search inside files, not only their names"><input type="checkbox" checked={content} onChange={(e) => setContent(e.target.checked)} /> contents</label>
          <label className="ks-check" title="Regular expression"><input type="checkbox" checked={regex} onChange={(e) => setRegex(e.target.checked)} /> regex</label>
          <label className="ks-check" title="Match case"><input type="checkbox" checked={cs} onChange={(e) => setCs(e.target.checked)} /> case</label>
        </div>
        <button className="ks-btn small primary" type="submit">Search</button>
      </form>
      {loading ? <Spinner /> : null}
      {error ? <ErrorBox error={error} /> : null}
      {res ? (
        <div className="ks-scroll">
          <p className="ks-dim ks-pad">{res.results.length} results · {res.visited} files checked{res.stopped ? ` · stopped early (${res.stopped})` : ""}</p>
          {res.results.map((r: any, i: number) => (
            <button key={i} className="ks-search-hit" onClick={() => openFile(root, r.path, { line: r.line })}>
              <span className="ks-ellipsis">{r.path}{r.line ? `:${r.line}` : ""}</span>
              {r.preview ? <span className="ks-dim ks-ellipsis ks-mono">{r.preview}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- templates

export function TemplatesPanel() {
  const { data, error, loading } = useAsync(() => rpc().call("templates.list"), []);
  const create = async (t: any) => {
    const name = await prompt(`New ${t.name} project`, t.id, "folder name");
    if (!name) return;
    try {
      const r = await rpc().call("templates.create", { template: t.id, dest: { root: primaryRoot(), path: "" }, name });
      toast(`Created ${r.path}`, "success");
      void openFile(primaryRoot(), r.open);
    } catch (e) {
      showError(e, "Create failed");
    }
  };
  return (
    <div className="ks-templates">
      <PanelHeader title="Project templates" />
      {loading ? <Spinner /> : error ? <ErrorBox error={error} /> : (
        <div className="ks-scroll ks-pad">
          {data.templates.map((t: any) => (
            <div key={t.id} className="ks-agent-card">
              <div className="ks-agent-head"><strong>{t.name}</strong><span className="ks-spacer" /><button className="ks-btn small primary" onClick={() => create(t)}>Create</button></div>
              <p className="ks-dim">{t.description}</p>
              {t.requires ? <p className="ks-dim">Needs: {t.requires}</p> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- settings

export function SettingsPanel() {
  const s = useStore((x) => x.settings);
  const info = useStore((x) => x.info);
  const set = (patch: Partial<Settings>) => {
    updateSettings(patch);
    if ("terminalFontSize" in patch || "fontFamily" in patch || "theme" in patch) setTimeout(applyTermSettings, 50);
  };
  const caps = info?.capabilities ?? {};
  return (
    <div className="ks-settings">
      <PanelHeader title="Settings" />
      <div className="ks-scroll ks-pad ks-form">
        <label>Theme <select value={s.theme} onChange={(e) => set({ theme: e.target.value as Settings["theme"] })}>
          <option value="auto">Match notebook / system</option><option value="dark">Dark</option><option value="light">Light</option>
        </select></label>
        <label>Editor font size <input type="number" min={9} max={28} value={s.editorFontSize} onChange={(e) => set({ editorFontSize: clampNum(e.target.value, 9, 28) })} /></label>
        <label>Terminal font size <input type="number" min={9} max={28} value={s.terminalFontSize} onChange={(e) => set({ terminalFontSize: clampNum(e.target.value, 9, 28) })} /></label>
        <label>Font family <input value={s.fontFamily} onChange={(e) => set({ fontFamily: e.target.value.slice(0, 300) })} /></label>
        <label>Tab size <select value={s.tabSize} onChange={(e) => set({ tabSize: Number(e.target.value) })}>{[2, 4, 8].map((n) => <option key={n}>{n}</option>)}</select></label>
        <label className="ks-check"><input type="checkbox" checked={s.wordWrap} onChange={(e) => set({ wordWrap: e.target.checked })} /> Wrap long lines</label>
        <label className="ks-check"><input type="checkbox" checked={s.autosave} onChange={(e) => set({ autosave: e.target.checked })} /> Autosave</label>
        <label>Autosave delay (ms) <input type="number" min={300} max={60000} step={100} value={s.autosaveDelay} onChange={(e) => set({ autosaveDelay: clampNum(e.target.value, 300, 60000) })} /></label>
        <label className="ks-check"><input type="checkbox" checked={s.lint} onChange={(e) => set({ lint: e.target.checked })} /> Check Python files for problems (ruff)</label>
        <label className="ks-check"><input type="checkbox" checked={s.formatOnSave} onChange={(e) => set({ formatOnSave: e.target.checked })} /> Format on Save (ruff or black, rustfmt)</label>
        <label className="ks-check"><input type="checkbox" checked={s.languageServer} onChange={(e) => set({ languageServer: e.target.checked, languageServerHint: false })} /> Use a Python language server (basedpyright, pylsp or jedi-language-server)</label>
        <p className="ks-dim">All of these use the tools installed in the notebook's environment. Autosave never formats. The language server gives completion, type errors, hover and go to definition; it stays in memory while Python files are open.</p>
        <label>Terminal scrollback (lines) <input type="number" min={500} max={50000} step={500} value={s.scrollback} onChange={(e) => set({ scrollback: clampNum(e.target.value, 500, 50000) })} /></label>
        <p className="ks-dim">Scrollback applies to new terminals.</p>
        <button className="ks-btn small" onClick={() => set(DEFAULT_SETTINGS)}>Reset to defaults</button>
        <CustomAgents />
        <h3 className="ks-subhead">This notebook</h3>
        <table className="ks-table compact"><tbody>
          <tr><td>Platform</td><td>{caps.display_name}</td></tr>
          <tr><td>Validation</td><td>{caps.validation?.status}</td></tr>
          <tr><td>Package</td><td>{info?.version}</td></tr>
          <tr><td>Runtime</td><td>{info?.runtime} (protocol {info?.protocol})</td></tr>
          <tr><td>Transports</td><td>{Object.entries(caps.transports ?? {}).filter(([, ok]) => ok).map(([name]) => name).join(", ")}</td></tr>
        </tbody></table>
        {caps.restrictions?.length ? <><h3 className="ks-subhead">Platform rules</h3><ul>{caps.restrictions.map((r: string, i: number) => <li key={i}>{r}</li>)}</ul></> : null}
      </div>
    </div>
  );
}

function clampNum(v: string, min: number, max: number) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : min;
}

function CustomAgents() {
  const { data, error, loading, reload } = useAsync(() => rpc().call("settings.get"), []);
  const [text, setText] = useState<string | null>(null);
  if (loading) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  const current = JSON.stringify(data.settings?.agents?.custom ?? [], null, 2);
  const save = async () => {
    try {
      const agents = JSON.parse(text ?? current);
      await storeSettings((cur) => ({ ...cur, agents: { ...(cur.agents ?? {}), custom: agents } }));
      toast("Custom agents saved", "success");
      setText(null);
      reload();
    } catch (e) {
      showError(e, "Invalid custom agents");
    }
  };
  return (
    <details className="ks-guide">
      <summary>Custom CLI agents</summary>
      <p className="ks-dim">A JSON list. Each agent: <code>{`{"id": "myagent", "name": "My agent", "command": ["myagent"], "install": ["npm", "install", "-g", "myagent"], "auth": "how to sign in"}`}</code>. Commands are run directly (no shell).</p>
      <textarea className="ks-mono" rows={8} value={text ?? current} onChange={(e) => setText(e.target.value)} aria-label="Custom agents JSON" />
      <button className="ks-btn small" onClick={save} disabled={text == null}>Save</button>
    </details>
  );
}

export function EmptyPanel() {
  return <Empty>Nothing here.</Empty>;
}
