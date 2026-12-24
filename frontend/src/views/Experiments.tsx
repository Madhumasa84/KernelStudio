import { useState } from "react";
import { Empty, ErrorBox, FeatureGate, IconButton, PanelHeader, Spinner, useAsync, useInterval } from "../components/common";
import { fmtDuration, primaryRoot, prompt, rpc, set, showError, toast, withConfirm } from "../lib/store";
import { MAX_SERIES } from "./charts";

export function ExperimentsPanel() {
  return (
    <div className="ks-experiments">
      <PanelHeader title="Experiments" />
      <FeatureGate name="experiments"><ExperimentsInner /></FeatureGate>
    </div>
  );
}

function ExperimentsInner() {
  const [tick, setTick] = useState(0);
  const [exp, setExp] = useState<string | null>(null);
  const exps = useAsync(() => rpc().call("exp.list"), [tick]);
  const runs = useAsync(() => rpc().call("exp.runs", exp ? { experiment: exp } : {}), [tick, exp]);
  const [sel, setSel] = useState<string[]>([]);
  useInterval(() => setTick((t) => t + 1), 5000);

  if (exps.loading && !exps.data) return <Spinner />;
  if (exps.error) return <ErrorBox error={exps.error} onRetry={exps.reload} />;
  const list: any[] = runs.data?.runs ?? [];
  const names = Object.fromEntries(list.map((r) => [r.id, r.name]));
  const keys = [...new Set(list.filter((r) => sel.includes(r.id)).flatMap((r) => Object.keys(r.metrics ?? {})))];

  const compare = () => {
    const ids = sel.slice(0, MAX_SERIES);
    set((s) => {
      const key = `chart:${ids.join(",")}`;
      const tab = { key, kind: "chart" as const, title: ids.length === 1 ? `Run ${names[ids[0]]}` : `Compare ${ids.length} runs`, data: { runIds: ids, keys, names } };
      return { tabs: s.tabs.some((t) => t.key === key) ? s.tabs : [...s.tabs, tab], activeTab: key };
    });
  };

  const exportRuns = async (format: "csv" | "json") => {
    const path = await prompt(`Export ${sel.length || "all"} run(s) as ${format.toUpperCase()}`, `experiments-export.${format}`, "path in your working folder");
    if (!path) return;
    try {
      const r = await rpc().call("exp.export", { format, run_ids: sel.length ? sel : undefined, experiment: sel.length ? undefined : exp ?? undefined, dest: { root: primaryRoot(), path } });
      toast(`Exported ${r.runs} run(s) to ${r.path}`, "success");
    } catch (e) {
      showError(e, "Export failed");
    }
  };

  return (
    <div className="ks-scroll">
      <div className="ks-form-row ks-pad">
        <label>Experiment <select value={exp ?? ""} onChange={(e) => { setExp(e.target.value || null); setSel([]); }}>
          <option value="">all</option>
          {(exps.data?.experiments ?? []).map((e: any) => <option key={e.id} value={e.name}>{e.name} ({e.runs})</option>)}
        </select></label>
        <IconButton icon="refresh" label="Refresh" onClick={() => setTick((t) => t + 1)} />
      </div>
      {!list.length ? (
        <Empty>
          <p>No runs yet. Log one from Python:</p>
          <pre className="ks-code">{`from kernelstudio import Experiment\nrun = Experiment("my-experiment", params={"lr": 1e-3})\nrun.log({"epoch": 1, "loss": 0.21})\nrun.finish()`}</pre>
        </Empty>
      ) : (
        <>
          <div className="ks-toolbar ks-pad">
            <button className="ks-btn small primary" disabled={!sel.length} onClick={compare}>{sel.length > 1 ? `Compare ${Math.min(sel.length, MAX_SERIES)}` : "Show curves"}</button>
            <button className="ks-btn small" onClick={() => exportRuns("csv")}>Export CSV</button>
            <button className="ks-btn small" onClick={() => exportRuns("json")}>Export JSON</button>
            {sel.length > MAX_SERIES ? <span className="ks-dim">Charts show the first {MAX_SERIES} selected runs.</span> : null}
          </div>
          <div className="ks-table-scroll">
            <table className="ks-table">
              <thead><tr><th aria-label="Select" /><th>Run</th><th>Status</th><th>Duration</th><th>Metrics (last)</th><th>Params</th><th>Git</th><th /></tr></thead>
              <tbody>
                {list.map((r) => (
                  <tr key={r.id} className={sel.includes(r.id) ? "selected" : ""}>
                    <td><input type="checkbox" aria-label={`Select ${r.name}`} checked={sel.includes(r.id)} onChange={(e) => setSel(e.target.checked ? [...sel, r.id] : sel.filter((x) => x !== r.id))} /></td>
                    <td title={r.id}><strong>{r.name}</strong><div className="ks-dim">{r.experiment}</div></td>
                    <td><span className={`ks-badge ${r.status === "completed" ? "ok" : r.status === "failed" ? "err" : ""}`}>{r.status}</span></td>
                    <td>{fmtDuration((r.finished_at ?? r.heartbeat ?? Date.now() / 1000) - r.started_at)}</td>
                    <td className="ks-small">{Object.entries(r.metrics ?? {}).slice(0, 6).map(([k, m]: any) => <div key={k}>{k}: {Number(m.last).toPrecision(4)}</div>)}</td>
                    <td className="ks-small">{Object.entries(r.params ?? {}).slice(0, 6).map(([k, v]) => <div key={k}>{k}={JSON.stringify(v)}</div>)}</td>
                    <td className="ks-small">{r.git?.commit ? <code title={r.git.branch}>{String(r.git.commit).slice(0, 8)}{r.git.dirty ? "*" : ""}</code> : "–"}</td>
                    <td><IconButton icon="trash" label={`Delete run ${r.name}`} danger onClick={async () => {
                      try {
                        const ok = await withConfirm("exp.delete_run", { run_id: r.id }, `Delete run ${r.name}?`, "Its metrics and artifact references are deleted. Files on disk are not touched.", { confirmLabel: "Delete" });
                        if (ok) { setSel(sel.filter((x) => x !== r.id)); setTick((t) => t + 1); }
                      } catch (e) { showError(e, "Delete failed"); }
                    }} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
