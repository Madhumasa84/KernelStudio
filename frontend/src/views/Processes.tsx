// Processes started by KernelStudio (terminals, agents, jobs). Only these
// can be signalled; nothing system-wide is exposed.

import { useState } from "react";
import { Empty, ErrorBox, IconButton, PanelHeader, useInterval, useAsync } from "../components/common";
import { fmtBytes, fmtDuration, rpc, showError, withConfirm } from "../lib/store";

export function ProcessesPanel() {
  const [tick, setTick] = useState(0);
  const { data, error } = useAsync(() => rpc().call("proc.list"), [tick]);
  const [showExited, setShowExited] = useState(false);
  useInterval(() => setTick((t) => t + 1), 2000);

  const signal = async (p: any, action: "interrupt" | "terminate" | "kill") => {
    try {
      if (action === "kill") {
        await withConfirm("proc.signal", { id: p.id, action }, `Force-kill ${p.label}?`,
          "The process and its children are killed immediately (SIGKILL) and cannot clean up. Unsaved work in it is lost.", { confirmLabel: "Force kill" });
      } else await rpc().call("proc.signal", { id: p.id, action });
      setTick((t) => t + 1);
    } catch (e) {
      showError(e, "Signal failed");
    }
  };

  const list: any[] = (data?.processes ?? []).filter((p: any) => showExited || p.state === "running");
  return (
    <div className="ks-processes">
      <PanelHeader title="Processes">
        <IconButton icon="refresh" label="Refresh" onClick={() => setTick((t) => t + 1)} />
      </PanelHeader>
      <p className="ks-dim ks-pad">Only programs started from KernelStudio are listed and can be stopped here.</p>
      <label className="ks-check ks-pad"><input type="checkbox" checked={showExited} onChange={(e) => setShowExited(e.target.checked)} /> Show exited</label>
      {error ? <ErrorBox error={error} /> : null}
      {!list.length ? <Empty>No managed processes are running.</Empty> : (
        <div className="ks-scroll">
          {list.map((p) => (
            <div key={p.id} className="ks-proc">
              <div className="ks-proc-head">
                <span className={`ks-status-dot ${p.state === "running" ? "ok" : "off"}`} aria-label={p.state} />
                <strong className="ks-ellipsis" title={(p.command ?? []).join(" ")}>{p.label}</strong>
                <span className="ks-badge">{p.kind}</span>
              </div>
              <div className="ks-proc-stats ks-dim">
                pid {p.pid} · {p.name ?? "–"} · CPU {p.cpu_percent ?? 0}% · {fmtBytes(p.rss_bytes)} · {p.processes ?? 1} proc · {fmtDuration(p.runtime_s)}
                {p.state !== "running" ? ` · exited ${p.signal ? `by ${p.signal}` : `with ${p.exit_code}`}` : ""}
              </div>
              {p.state === "running" ? (
                <div className="ks-proc-actions">
                  <button className="ks-btn small" onClick={() => signal(p, "interrupt")} title="Send Ctrl+C (SIGINT)">Interrupt</button>
                  <button className="ks-btn small" onClick={() => signal(p, "terminate")} title="Ask to exit (SIGTERM)">Stop</button>
                  <button className="ks-btn small danger" onClick={() => signal(p, "kill")} title="SIGKILL after confirmation">Force kill…</button>
                </div>
              ) : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
