// Workspace export/restore. The user reviews the exact file list before an
// archive is written; credentials are excluded and flagged files need an
// explicit opt-in. Restores never overwrite without confirmation.

import { useMemo, useState } from "react";
import { Empty, ErrorBox, PanelHeader, Section, Spinner } from "../components/common";
import { download } from "../lib/files";
import { confirm, fmtBytes, primaryRoot, prompt, rpc, showError, toast, useStore } from "../lib/store";

export function WorkspacePanel() {
  const [mode, setMode] = useState<"export" | "restore">("export");
  return (
    <div className="ks-workspace">
      <PanelHeader title="Save & restore" />
      <div className="ks-segmented" role="tablist">
        <button role="tab" aria-selected={mode === "export"} className={mode === "export" ? "active" : ""} onClick={() => setMode("export")}>Export</button>
        <button role="tab" aria-selected={mode === "restore"} className={mode === "restore" ? "active" : ""} onClick={() => setMode("restore")}>Restore</button>
      </div>
      <div className="ks-scroll">{mode === "export" ? <Export /> : <Restore />}</div>
    </div>
  );
}

const STATUS_LABEL: Record<string, string> = { include: "Included", optional: "Large or binary (opt-in)", secret: "Looks like a secret (opt-in)", blocked: "Credentials (never exported)", skip: "Skipped" };

function Export() {
  const rs = (useStore((s) => s.info?.welcome?.roots) as any[] | undefined) ?? [];
  const writable = rs.filter((r) => r.writable);
  const [root, setRoot] = useState(primaryRoot());
  const [path, setPath] = useState("");
  const [plan, setPlan] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [flagged, setFlagged] = useState<Set<string>>(new Set());
  const [opts, setOpts] = useState({ experiments: true, settings: true, pip_freeze: true });
  const [result, setResult] = useState<any>(null);

  const scan = async () => {
    setLoading(true); setError(null); setResult(null);
    try {
      const p = await rpc().call("workspace.plan", { root, path }, undefined, 300_000);
      setPlan(p);
      setPicked(new Set(p.files.filter((f: any) => f.status === "include").map((f: any) => f.path)));
      setFlagged(new Set());
    } catch (e) { setError(e); } finally { setLoading(false); }
  };

  const groups = useMemo(() => {
    const g: Record<string, any[]> = {};
    for (const f of plan?.files ?? []) (g[f.status] ??= []).push(f);
    return g;
  }, [plan]);

  const total = (plan?.files ?? []).filter((f: any) => picked.has(f.path)).reduce((a: number, f: any) => a + f.size, 0);

  const run = async () => {
    const dest = await prompt("Archive name", "workspace.zip", "written to your working folder");
    if (!dest) return;
    const ok = await confirm(`Export ${picked.size} files?`, `${fmtBytes(total)} of files${opts.experiments ? ", experiment results" : ""}${opts.settings ? ", KernelStudio settings" : ""}${opts.pip_freeze ? ", a pip package list" : ""} will be written to ${dest}. Review the list: automatic checks cannot guarantee that source files contain no hard-coded secrets.`, { danger: false, confirmLabel: "Export" });
    if (!ok) return;
    try {
      const r = await rpc().call("workspace.export", {
        root, path, dest: { root: primaryRoot(), path: dest }, files: [...picked], allow_flagged: [...flagged].filter((f) => picked.has(f)), ...opts,
      }, undefined, 1_800_000);
      setResult({ ...r, dest });
      toast(`Exported ${r.files} files to ${dest}`, "success");
    } catch (e: any) {
      if (e?.code === "already_exists" || e?.code === "conflict") {
        if (await confirm(`${dest} exists. Replace it?`, undefined, { confirmLabel: "Replace" })) {
          try {
            const r = await rpc().call("workspace.export", { root, path, dest: { root: primaryRoot(), path: dest }, files: [...picked], allow_flagged: [...flagged], ...opts, overwrite: true, confirm: true }, undefined, 1_800_000);
            setResult({ ...r, dest });
          } catch (e2) { showError(e2, "Export failed"); }
        }
      } else showError(e, "Export failed");
    }
  };

  const toggle = (f: any) => {
    const p = new Set(picked);
    if (p.has(f.path)) p.delete(f.path);
    else {
      p.add(f.path);
      if (f.status === "secret") setFlagged(new Set(flagged).add(f.path));
    }
    setPicked(p);
  };

  return (
    <div className="ks-pad">
      <p className="ks-dim">Creates a .zip with your project files and a manifest. API keys, SSH keys, agent sign-ins, .env files, Git credentials and terminal transcripts are never included. Running processes and GPU memory cannot be saved.</p>
      <div className="ks-form-row">
        <label>From <select value={root} onChange={(e) => setRoot(e.target.value)}>{writable.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select></label>
        <input aria-label="Folder" value={path} onChange={(e) => setPath(e.target.value)} placeholder="(top folder)" />
        <button className="ks-btn primary" onClick={scan} disabled={loading}>{plan ? "Rescan" : "Review files"}</button>
      </div>
      {loading ? <Spinner label="Scanning" /> : null}
      {error ? <ErrorBox error={error} /> : null}
      {plan ? (
        <>
          <div className="ks-info-bar">{plan.notice}</div>
          {plan.truncated ? <div className="ks-info-bar">The folder is very large; only part of it was listed.</div> : null}
          {(["include", "secret", "optional", "blocked", "skip"] as const).map((st) => groups[st]?.length ? (
            <Section key={st} title={`${STATUS_LABEL[st]} (${groups[st].length})`} defaultOpen={st === "include" || st === "secret"}>
              {groups[st].slice(0, 2000).map((f) => (
                <label key={f.path} className={`ks-file-pick ${st}`} title={f.reason ?? ""}>
                  <input type="checkbox" disabled={st === "blocked" || st === "skip"} checked={picked.has(f.path)} onChange={() => toggle(f)} />
                  <span className="ks-ellipsis">{f.path}</span>
                  <span className="ks-dim">{fmtBytes(f.size)}</span>
                  {f.reason && st !== "include" ? <span className="ks-dim ks-ellipsis">{f.reason}</span> : null}
                </label>
              ))}
            </Section>
          ) : null)}
          {plan.skipped_dirs?.length ? (
            <p className="ks-dim">Skipped folders: {plan.skipped_dirs.slice(0, 20).map((d: any, i: number) => (
              <span key={d.path} title={d.reason}>{i ? ", " : ""}{d.path}/</span>
            ))}{plan.skipped_dirs.length > 20 ? "…" : ""}</p>
          ) : null}
          <fieldset className="ks-fieldset">
            <legend>Also include</legend>
            <label className="ks-check"><input type="checkbox" checked={opts.experiments} disabled={!plan.experiments?.available} onChange={(e) => setOpts({ ...opts, experiments: e.target.checked })} /> Experiment results ({plan.experiments?.runs ?? 0} runs)</label>
            <label className="ks-check"><input type="checkbox" checked={opts.settings} onChange={(e) => setOpts({ ...opts, settings: e.target.checked })} /> KernelStudio preferences</label>
            <label className="ks-check"><input type="checkbox" checked={opts.pip_freeze} onChange={(e) => setOpts({ ...opts, pip_freeze: e.target.checked })} /> Installed Python packages (pip freeze, without URLs)</label>
          </fieldset>
          <button className="ks-btn primary" disabled={!picked.size} onClick={run}>Export {picked.size} files ({fmtBytes(total)})</button>
        </>
      ) : null}
      {result ? (
        <div className="ks-success">
          <p>Saved <strong>{result.dest}</strong> ({fmtBytes(result.size)}).</p>
          <button className="ks-btn small" onClick={() => download(primaryRoot(), result.dest)}>Download to this computer</button>
          <SaveGuide />
        </div>
      ) : <SaveGuide />}
    </div>
  );
}

function SaveGuide() {
  return (
    <details className="ks-guide">
      <summary>Ways to keep your work after the session ends</summary>
      <ul>
        <li><strong>GitHub</strong>: commit in the Git panel, then Push (asks first and runs in a terminal).</li>
        <li><strong>Kaggle</strong>: files in /kaggle/working are kept as notebook output when you use "Save Version".</li>
        <li><strong>Hugging Face Hub</strong>: in a terminal, <code>huggingface-cli upload &lt;repo&gt; &lt;folder&gt;</code> after signing in.</li>
        <li><strong>Colab</strong>: mount Google Drive from Python with <code>kernelstudio.colab_mount_drive()</code> (asks for your permission) and copy the archive there.</li>
        <li><strong>Manual</strong>: download the archive to your computer.</li>
      </ul>
    </details>
  );
}

function Restore() {
  const [archive, setArchive] = useState("workspace.zip");
  const [dest, setDest] = useState("restored");
  const [plan, setPlan] = useState<any>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [opts, setOpts] = useState({ experiments: true, settings: false, overwrite: false });
  const root = primaryRoot();
  const params = () => ({ archive: { root, path: archive }, dest: { root, path: dest }, ...opts, overwrite: opts.overwrite });

  const check = async () => {
    setLoading(true); setError(null);
    try { setPlan(await rpc().call("workspace.restore_plan", params(), undefined, 300_000)); } catch (e) { setError(e); setPlan(null); } finally { setLoading(false); }
  };

  const run = async () => {
    const conflicts = plan.files.filter((f: any) => f.state === "differs").length;
    const ok = await confirm(`Restore into ${dest || "the top folder"}?`,
      conflicts ? (opts.overwrite ? `${conflicts} existing files differ and WILL BE REPLACED.` : `${conflicts} existing files differ and will be kept as they are.`) : "No existing files will be changed.",
      { danger: opts.overwrite && conflicts > 0, confirmLabel: "Restore" });
    if (!ok) return;
    try {
      const r = await rpc().call("workspace.restore", { ...params(), confirm: true }, undefined, 1_800_000);
      toast(`Restored ${r.written} files${r.conflicts?.length ? `, kept ${r.conflicts.length} existing` : ""}${r.errors?.length ? `, ${r.errors.length} errors` : ""}`, r.errors?.length ? "error" : "success");
      setPlan(null);
    } catch (e) { showError(e, "Restore failed"); }
  };

  return (
    <div className="ks-pad">
      <p className="ks-dim">Archives are checked before anything is written: unsafe paths, links, oversized or highly compressed entries are rejected.</p>
      <label>Archive (in your working folder) <input value={archive} onChange={(e) => setArchive(e.target.value)} /></label>
      <label>Restore into folder <input value={dest} onChange={(e) => setDest(e.target.value)} placeholder="(top folder)" /></label>
      <label className="ks-check"><input type="checkbox" checked={opts.experiments} onChange={(e) => setOpts({ ...opts, experiments: e.target.checked })} /> Merge experiment results</label>
      <label className="ks-check"><input type="checkbox" checked={opts.settings} onChange={(e) => setOpts({ ...opts, settings: e.target.checked })} /> Restore KernelStudio preferences</label>
      <label className="ks-check"><input type="checkbox" checked={opts.overwrite} onChange={(e) => setOpts({ ...opts, overwrite: e.target.checked })} /> Replace existing files that differ</label>
      <button className="ks-btn primary" onClick={check} disabled={loading}>Check archive</button>
      {loading ? <Spinner /> : null}
      {error ? <ErrorBox error={error} /> : null}
      {plan ? (
        <div>
          <p>Created {plan.manifest?.created_ms ? new Date(plan.manifest.created_ms).toLocaleString() : "?"} on {plan.manifest?.provider?.display_name ?? plan.manifest?.provider?.name ?? "?"} · {fmtBytes(plan.total_bytes)} · {fmtBytes(plan.free_bytes)} free</p>
          {plan.manifest?.not_included?.length ? <details><summary>Not included in this archive</summary><ul>{plan.manifest.not_included.map((n: string, i: number) => <li key={i}>{n}</li>)}</ul></details> : null}
          {plan.manifest?.references ? <details><summary>Models and datasets referenced</summary><pre className="ks-code">{JSON.stringify(plan.manifest.references, null, 2)}</pre></details> : null}
          <table className="ks-table compact">
            <thead><tr><th>File</th><th>Size</th><th>State</th></tr></thead>
            <tbody>{plan.files.slice(0, 2000).map((f: any) => <tr key={f.path}><td>{f.path}</td><td>{fmtBytes(f.size)}</td><td><span className={`ks-badge ${f.state === "differs" ? "warn" : f.state === "blocked" ? "err" : ""}`}>{f.state}</span></td></tr>)}</tbody>
          </table>
          {!plan.files.length ? <Empty>The archive contains no files.</Empty> : null}
          <button className="ks-btn primary" onClick={run}>Restore</button>
        </div>
      ) : null}
    </div>
  );
}
