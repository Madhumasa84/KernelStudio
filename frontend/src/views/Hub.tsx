// Model and dataset managers. Search, metadata and downloads go through the
// Python adapters (huggingface_hub, kagglehub); the Rust runtime owns the
// download jobs, progress events, disk checks and cancellation. Nothing
// downloaded is ever executed.

import { useEffect, useState } from "react";
import { Empty, ErrorBox, FeatureGate, IconButton, PanelHeader, ProgressBar, Section, Spinner, useAsync } from "../components/common";
import { openFile } from "../lib/files";
import { confirm, fmtBytes, prompt, rpc, set, showError, toast, useStore, withConfirm } from "../lib/store";
import { create } from "zustand";

// ---------------------------------------------------------------- jobs

export const useJobs = create<{ jobs: Record<number, any> }>(() => ({ jobs: {} }));

export function wireJobEvents() {
  const put = (j: any) => useJobs.setState((s) => ({ jobs: { ...s.jobs, [j.id]: { ...s.jobs[j.id], ...j } } }));
  rpc().on("job.progress", (p) => useJobs.setState((s) => ({ jobs: { ...s.jobs, [p.id]: { ...s.jobs[p.id], id: p.id, state: "running", progress: p.progress } } })));
  rpc().on("job.finished", (j) => {
    put(j);
    if (j.state === "completed") toast(`Download finished: ${j.args?.repo_id ?? j.args?.handle ?? j.op}`, "success");
    else if (j.state === "failed") toast(`Download failed: ${j.error?.message ?? "see the job log"}`, "error");
  });
  rpc().call("jobs.list").then((r) => r.jobs.forEach(put)).catch(() => {});
}

async function startJob(adapter: string, op: string, args: any, what: string, bytes?: number | null) {
  const ok = await confirm(`Download ${what}?`, `${bytes ? `About ${fmtBytes(bytes)} will be downloaded. ` : ""}Free disk space is checked first. Downloaded files are never executed by KernelStudio.`, { danger: false, confirmLabel: "Download" });
  if (!ok) return;
  try {
    const j = await rpc().call("jobs.start", { adapter, op, args: { ...args, estimated_bytes: bytes ?? undefined } });
    useJobs.setState((s) => ({ jobs: { ...s.jobs, [j.id]: j } }));
  } catch (e) {
    showError(e, "Cannot start download");
  }
}

function Jobs({ filter }: { filter: (j: any) => boolean }) {
  const jobs = Object.values(useJobs((s) => s.jobs)).filter(filter).sort((a, b) => b.id - a.id);
  if (!jobs.length) return null;
  return (
    <Section title={`Downloads (${jobs.filter((j) => j.state === "running").length} running)`}>
      {jobs.map((j) => {
        const p = j.progress ?? {};
        const frac = p.total ? Math.min(1, (p.bytes ?? 0) / p.total) : null;
        return (
          <div key={j.id} className="ks-job">
            <div className="ks-list-row">
              <span className="ks-ellipsis">{j.args?.repo_id ?? j.args?.handle ?? j.op}</span>
              <span className={`ks-badge ${j.state === "completed" ? "ok" : j.state === "failed" ? "err" : ""}`}>{j.state}</span>
              {j.state === "running" ? <IconButton icon="stop" label="Cancel download" danger onClick={() => rpc().call("jobs.cancel", { id: j.id }).catch((e) => showError(e))} /> : null}
            </div>
            {j.state === "running" ? <ProgressBar value={frac} label="Download progress" /> : null}
            {j.state === "running" ? <div className="ks-dim">{fmtBytes(p.bytes)}{p.total ? ` of ${fmtBytes(p.total)}` : ""}{p.stage ? ` · ${p.stage}` : ""}</div> : null}
            {j.state === "completed" && j.result?.path ? <div className="ks-dim ks-ellipsis" title={j.result.path}>Saved to {j.result.path}</div> : null}
            {j.state === "failed" ? <div className="ks-error-text">{j.error?.message}{j.error?.hint ? ` — ${j.error.hint}` : ""}</div> : null}
          </div>
        );
      })}
    </Section>
  );
}

// ---------------------------------------------------------------- helpers

function query(adapter: string, op: string, args: any = {}) {
  return rpc().call("adapter.query", { adapter, op, args }, undefined, 130_000);
}

function SearchBox({ placeholder, onSearch }: { placeholder: string; onSearch: (q: string) => void }) {
  const [q, setQ] = useState("");
  return (
    <form className="ks-search-box" onSubmit={(e) => { e.preventDefault(); onSearch(q.trim()); }}>
      <input aria-label={placeholder} placeholder={placeholder} value={q} onChange={(e) => setQ(e.target.value)} />
      <button className="ks-btn small" type="submit">Search</button>
    </form>
  );
}

function Source({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <div className="ks-segmented" role="tablist">
      {options.map(([v, label]) => <button key={v} role="tab" aria-selected={value === v} className={value === v ? "active" : ""} onClick={() => onChange(v)}>{label}</button>)}
    </div>
  );
}

// ---------------------------------------------------------------- models

export function ModelsPanel() {
  return (
    <div className="ks-hub">
      <PanelHeader title="Models" />
      <FeatureGate name="models"><ModelsInner /></FeatureGate>
    </div>
  );
}

function ModelsInner() {
  const [src, setSrc] = useState("hf");
  const [results, setResults] = useState<any[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [task, setTask] = useState("");
  const [detail, setDetail] = useState<any>(null);

  const search = async (q: string) => {
    setLoading(true); setError(null); setDetail(null);
    try {
      setResults(src === "hf" ? await query("hub", "search", { query: q, task: task || undefined }) : await query("kaggle", "model_search", { query: q }));
    } catch (e) { setError(e); setResults(null); } finally { setLoading(false); }
  };

  const open = async (id: string) => {
    setDetail({ loading: true, id });
    try { setDetail(await query("hub", "info", { repo_id: id })); } catch (e) { setDetail({ error: e, id }); }
  };

  return (
    <div className="ks-scroll">
      <Source value={src} onChange={(v) => { setSrc(v); setResults(null); setDetail(null); }} options={[["hf", "Hugging Face"], ["kaggle", "Kaggle"], ["cache", "Local cache"]]} />
      {src === "cache" ? <HfCache /> : (
        <>
          <SearchBox placeholder={src === "hf" ? "Search models (e.g. qwen, clip, vla)" : "Search Kaggle models"} onSearch={search} />
          {src === "hf" ? (
            <label className="ks-pad">Task <select value={task} onChange={(e) => setTask(e.target.value)}>
              <option value="">any</option>
              {["text-generation", "image-text-to-text", "feature-extraction", "sentence-similarity", "image-classification", "object-detection", "image-segmentation", "robotics", "reinforcement-learning", "automatic-speech-recognition"].map((t) => <option key={t}>{t}</option>)}
            </select></label>
          ) : null}
          {src === "kaggle" ? <KaggleStatus /> : null}
          {loading ? <Spinner /> : null}
          {error ? <ErrorBox error={error} /> : null}
          {detail ? <ModelDetail d={detail} onClose={() => setDetail(null)} /> : results ? (
            results.length ? results.map((m: any) => (
              <div key={m.id ?? m.ref} className="ks-list-row ks-result">
                {src === "hf" ? <button className="ks-link ks-ellipsis" onClick={() => open(m.id)}>{m.id}</button> : <span className="ks-ellipsis">{m.ref ?? m.title}</span>}
                <span className="ks-dim">{m.task ?? m.subtitle ?? ""}</span>
                {m.gated ? <span className="ks-badge">gated</span> : null}
                {src === "hf" ? <span className="ks-dim">↓{m.downloads ?? 0}</span> : (
                  <button className="ks-btn small" onClick={async () => {
                    const h = await prompt("Kaggle model handle", m.ref ? `${m.ref}/` : "", "owner/model/framework/variation");
                    if (h) void startJob("kaggle", "model_download", { handle: h }, h);
                  }}>Download…</button>
                )}
              </div>
            )) : <Empty>No results.</Empty>
          ) : null}
        </>
      )}
      <Jobs filter={(j) => j.op === "download" || j.op === "model_download"} />
    </div>
  );
}

function ModelDetail({ d, onClose }: { d: any; onClose: () => void }) {
  const [revision, setRevision] = useState("");
  const [allowPickle, setAllowPickle] = useState(false);
  if (d.loading) return <Spinner />;
  if (d.error) return <ErrorBox error={d.error} />;
  const size = d.safetensors && !allowPickle ? d.preferred_size : d.total_size;
  return (
    <div className="ks-detail">
      <div className="ks-list-row"><strong className="ks-ellipsis">{d.id}</strong><IconButton icon="close" label="Back to results" onClick={onClose} /></div>
      <dl className="ks-dl">
        <dt>License</dt><dd>{d.license ?? "not stated — check the model card"}</dd>
        <dt>Task</dt><dd>{d.task ?? "–"} {d.library ? `· ${d.library}` : ""}</dd>
        <dt>Revision</dt><dd><code>{d.sha?.slice(0, 12)}</code></dd>
        <dt>Size</dt><dd>{fmtBytes(size)}{d.safetensors && !allowPickle ? " (safetensors only)" : ""}</dd>
        <dt>Weights</dt><dd>{d.safetensors ? "safetensors available" : d.pickle_files?.length ? "pickle-based only (.bin/.pt) — load with care" : "–"}</dd>
        <dt>Access</dt><dd>{d.gated ? `gated (${d.gated}) — accept the terms on huggingface.co and sign in first` : d.private ? "private" : "public"}</dd>
      </dl>
      {d.notes?.map((n: string, i: number) => <div key={i} className="ks-info-bar">{n}</div>)}
      <p><a href={d.url} target="_blank" rel="noopener noreferrer">Model card</a></p>
      <label>Revision (branch, tag or commit) <input value={revision} onChange={(e) => setRevision(e.target.value)} placeholder="main" /></label>
      {d.safetensors && d.pickle_files?.length ? <label className="ks-check"><input type="checkbox" checked={allowPickle} onChange={(e) => setAllowPickle(e.target.checked)} /> Also download pickle-format weights</label> : null}
      <button className="ks-btn primary" onClick={() => startJob("hub", "download", { repo_id: d.id, revision: revision || undefined, prefer_safetensors: !allowPickle }, d.id, size)}>Download</button>
      <details><summary>Files ({d.files?.length ?? 0})</summary>
        <table className="ks-table compact"><tbody>{(d.files ?? []).slice(0, 300).map((f: any) => <tr key={f.name}><td>{f.name}</td><td>{fmtBytes(f.size)}</td></tr>)}</tbody></table>
      </details>
    </div>
  );
}

function HfCache() {
  const { data, error, loading, reload } = useAsync(() => query("hub", "cache"), []);
  if (loading) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  return (
    <div>
      <div className="ks-list-row ks-pad"><span>Hugging Face cache: {fmtBytes(data.size_on_disk)}</span><IconButton icon="refresh" label="Refresh" onClick={reload} /></div>
      {!data.repos.length ? <Empty>Nothing cached yet.</Empty> : data.repos.map((r: any) => (
        <div key={`${r.repo_type}:${r.repo_id}`} className="ks-list-row">
          <span className="ks-ellipsis" title={r.path}>{r.repo_id}</span>
          <span className="ks-badge">{r.repo_type}</span>
          <span className="ks-dim">{fmtBytes(r.size_on_disk)}</span>
          <IconButton icon="trash" label="Remove from cache" danger onClick={async () => {
            try {
              const res = await withConfirm("adapter.query", { adapter: "hub", op: "remove", args: { repo_id: r.repo_id, repo_type: r.repo_type } },
                `Remove ${r.repo_id} from the cache?`, `Frees about ${fmtBytes(r.size_on_disk)}. It can be downloaded again later.`, { confirmLabel: "Remove" });
              if (res) { toast(`Removed ${r.repo_id}`, "success"); reload(); }
            } catch (e) { showError(e, "Remove failed"); }
          }} />
        </div>
      ))}
    </div>
  );
}

function KaggleStatus() {
  const { data } = useAsync(() => query("kaggle", "status"), []);
  if (!data) return null;
  if (data.in_kaggle || data.credentials?.env || data.credentials?.file) return null;
  return <div className="ks-info-bar">{data.hint}</div>;
}

// ---------------------------------------------------------------- datasets

export function DataPanel() {
  return (
    <div className="ks-hub">
      <PanelHeader title="Datasets" />
      <FeatureGate name="datasets"><DataInner /></FeatureGate>
    </div>
  );
}

function DataInner() {
  const [src, setSrc] = useState("local");
  const [results, setResults] = useState<any[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<any>(null);
  useEffect(() => { setResults(null); setPreview(null); setError(null); }, [src]);

  const search = async (q: string) => {
    setLoading(true); setError(null);
    try { setResults(src === "hf" ? await query("hub", "dataset_search", { query: q }) : await query("kaggle", "dataset_search", { query: q })); }
    catch (e) { setError(e); } finally { setLoading(false); }
  };

  return (
    <div className="ks-scroll">
      <Source value={src} onChange={setSrc} options={[["local", "Attached & local"], ["hf", "Hugging Face"], ["kaggle", "Kaggle"]]} />
      {src === "local" ? <LocalSources /> : (
        <>
          <SearchBox placeholder={src === "hf" ? "Search Hugging Face datasets" : "Search Kaggle datasets"} onSearch={search} />
          {src === "kaggle" ? <KaggleStatus /> : null}
          <p className="ks-dim ks-pad">Check each dataset's license and terms (and any competition rules) before using it.</p>
          {loading ? <Spinner /> : null}
          {error ? <ErrorBox error={error} /> : null}
          {preview ? <HfDatasetPreview id={preview} onClose={() => setPreview(null)} /> : results?.map((d: any) => (
            <div key={d.id ?? d.ref} className="ks-list-row ks-result">
              <span className="ks-ellipsis" title={d.title}>{d.id ?? d.ref}</span>
              {d.licenseName ? <span className="ks-dim">{d.licenseName}</span> : null}
              {d.totalBytes ? <span className="ks-dim">{fmtBytes(Number(d.totalBytes))}</span> : null}
              {d.gated ? <span className="ks-badge">gated</span> : null}
              {src === "hf" ? <button className="ks-btn small" onClick={() => setPreview(d.id)}>Preview</button> : null}
              <button className="ks-btn small" onClick={() => src === "hf" ? startJob("hub", "dataset_download", { repo_id: d.id }, d.id) : startJob("kaggle", "dataset_download", { handle: d.ref }, d.ref, d.totalBytes ? Number(d.totalBytes) : null)}>Download</button>
            </div>
          ))}
        </>
      )}
      <Jobs filter={(j) => j.op === "dataset_download"} />
    </div>
  );
}

function LocalSources() {
  const { data, error, loading, reload } = useAsync(() => rpc().call("data.sources", {}, undefined, 60_000), []);
  const rs = (useStore((s) => s.info?.welcome?.roots) as any[] | undefined) ?? [];
  if (loading) return <Spinner />;
  if (error) return <ErrorBox error={error} onRetry={reload} />;
  return (
    <div>
      {!data.sources.length ? <Empty>No attached datasets were found in read-only locations. Open data files from the explorer to preview them.</Empty> : data.sources.map((s: any) => (
        <div key={`${s.root}:${s.path}`} className="ks-list-row">
          <button className="ks-link ks-ellipsis" onClick={() => set({ activity: "files" })} title={`${rs.find((r) => r.id === s.root)?.label}/${s.path}`}>{s.path}</button>
          <span className="ks-badge">{s.kind}</span>
          <span className="ks-dim">{fmtBytes(s.bytes)}{s.size_complete ? "" : "+"} · {s.files}{s.size_complete ? "" : "+"} files</span>
        </div>
      ))}
      <p className="ks-dim ks-pad">Click a .csv, .jsonl or .parquet file in the explorer to see its schema, statistics and a sample of rows. Only a bounded sample is read.</p>
    </div>
  );
}

function HfDatasetPreview({ id, onClose }: { id: string; onClose: () => void }) {
  const [sel, setSel] = useState<{ config?: string; split?: string }>({});
  const { data, error, loading } = useAsync(() => query("data", "hf_preview", { repo_id: id, ...sel }), [id, sel.config, sel.split]);
  return (
    <div className="ks-detail">
      <div className="ks-list-row"><strong>{id}</strong><IconButton icon="close" label="Back" onClick={onClose} /></div>
      {loading ? <Spinner /> : error ? <ErrorBox error={error} /> : (
        <>
          <label>Split <select value={`${data.config}/${data.split}`} onChange={(e) => { const [config, split] = e.target.value.split("/"); setSel({ config, split }); }}>
            {data.splits.map((s: any) => <option key={`${s.config}/${s.split}`} value={`${s.config}/${s.split}`}>{s.config} / {s.split}</option>)}
          </select></label>
          <div className="ks-table-scroll">
            <table className="ks-table">
              <thead><tr>{data.columns.map((c: any) => <th key={c.name} title={c.type}>{c.name}</th>)}</tr></thead>
              <tbody>{data.rows.map((r: any[], i: number) => <tr key={i}>{r.map((v, j) => <td key={j}>{v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v)}</td>)}</tr>)}</tbody>
            </table>
          </div>
          <p className="ks-dim">First rows from the Hugging Face dataset viewer. Nothing is downloaded or executed locally.</p>
        </>
      )}
    </div>
  );
}

export { openFile };
