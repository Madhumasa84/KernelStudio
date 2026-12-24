import { useEffect } from "react";
import { Empty, PanelHeader, ProgressBar } from "../components/common";
import { useRes, wantFast } from "../lib/resources";
import { fmtBytes } from "../lib/store";
import { LineChart } from "./charts";

export function ResourcesPanel() {
  const { latest, history, cgroup } = useRes();
  useEffect(() => {
    wantFast(true);
    return () => wantFast(false);
  }, []);
  if (!latest) return <div className="ks-resources"><PanelHeader title="Resources" /><Empty>Waiting for the first sample…</Empty></div>;
  const t0 = history[0]?.ts ?? latest.ts;
  const xs = history.map((h) => (h.ts - t0) / 1000);
  const cpu = latest.cpu ?? {};
  const mem = latest.memory ?? {};
  const gpu = latest.gpu ?? {};
  return (
    <div className="ks-resources">
      <PanelHeader title="Resources" />
      <div className="ks-scroll ks-pad">
        <div className="ks-tile">
          <div className="ks-tile-head"><span>CPU</span><strong>{cpu.percent != null ? `${cpu.percent}%` : "–"}</strong></div>
          <ProgressBar value={cpu.percent != null ? cpu.percent / 100 : null} label="CPU utilization" />
          <div className="ks-dim">
            {cpu.cores_used ?? "–"} of {cpu.allocation ?? cpu.visible_cores} cores
            {cpu.quota ? ` (cgroup quota ${cpu.quota})` : ""} · {cpu.visible_cores} visible · source: {cpu.source}
          </div>
          <LineChart height={110} yMin={0} yMax={100} unit="%" xLabel="seconds" series={[{ label: "CPU", x: xs, y: history.map((h) => h.cpu?.percent ?? NaN) }]} />
        </div>
        <div className="ks-tile">
          <div className="ks-tile-head"><span>Memory</span><strong>{fmtBytes(mem.used)} / {fmtBytes(mem.limit)}</strong></div>
          <ProgressBar value={mem.percent != null ? mem.percent / 100 : null} label="Memory use" />
          <div className="ks-dim">{mem.percent ?? "–"}% of the {mem.source === "cgroup" ? "container limit" : "host memory"} · source: {mem.source}</div>
          <LineChart height={110} yMin={0} yMax={100} unit="%" xLabel="seconds" series={[{ label: "Memory", x: xs, y: history.map((h) => h.memory?.percent ?? NaN) }]} />
        </div>
        <div className="ks-tile">
          <div className="ks-tile-head"><span>GPU</span><strong>{gpu.available ? `${gpu.devices?.length ?? 0} device(s)` : "none"}</strong></div>
          {gpu.available ? (gpu.devices ?? []).map((d: any) => (
            <div key={d.index} className="ks-gpu">
              <div>{d.index}: {d.name}</div>
              <div className="ks-dim">Utilization {d.utilization ?? "–"}%{d.temperature != null ? ` · ${d.temperature}°C` : ""}{d.power_w != null ? ` · ${d.power_w} W` : ""}</div>
              <ProgressBar value={d.utilization != null ? d.utilization / 100 : null} label={`GPU ${d.index} utilization`} />
              <div className="ks-dim">Memory {fmtBytes(d.memory_used)} / {fmtBytes(d.memory_total)}</div>
              <ProgressBar value={d.memory_total ? d.memory_used / d.memory_total : null} label={`GPU ${d.index} memory`} />
            </div>
          )) : <p className="ks-dim">{gpu.reason ?? "No GPU information."}</p>}
        </div>
        <div className="ks-tile">
          <div className="ks-tile-head"><span>Disk</span></div>
          {(latest.disk ?? []).map((d: any) => (
            <div key={d.root} className="ks-disk">
              <div>{d.label} <span className="ks-dim">{fmtBytes(d.total - d.free)} used · {fmtBytes(d.free)} free</span></div>
              <ProgressBar value={d.total ? (d.total - d.free) / d.total : null} label={`${d.label} disk use`} />
            </div>
          ))}
        </div>
        <div className="ks-tile">
          <div className="ks-tile-head"><span>KernelStudio processes</span><strong>{latest.managed?.count ?? 0}</strong></div>
          <div className="ks-dim">CPU {latest.managed?.cpu_percent ?? 0}% · {fmtBytes(latest.managed?.rss_bytes)}</div>
          <table className="ks-table compact">
            <tbody>
              {(latest.managed?.top ?? []).map((p: any) => <tr key={p.id}><td className="ks-ellipsis">{p.label}</td><td>{p.cpu_percent}%</td><td>{fmtBytes(p.rss_bytes)}</td></tr>)}
            </tbody>
          </table>
        </div>
        <p className="ks-dim">Sampling every 2 s while this panel is open (10 s otherwise). cgroup: {cgroup?.version ? `v${cgroup.version}` : "not detected"}.</p>
      </div>
    </div>
  );
}
