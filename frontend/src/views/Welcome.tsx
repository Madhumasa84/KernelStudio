import { Icon } from "../components/common";
import { set, useStore } from "../lib/store";
import { createTerminal } from "../lib/terminals";
import { openRepository } from "./Git";

export function Welcome() {
  const info = useStore((s) => s.info);
  const caps = info?.capabilities ?? {};
  const features: Record<string, { enabled: boolean; reason?: string }> = caps.features ?? {};
  const disabled = Object.entries(features).filter(([, f]) => !f.enabled);
  const terminal = features.terminal ?? { enabled: true };
  const agents = features.agents ?? { enabled: true };
  // A clone needs Git, and the terminal it runs in.
  const noClone = [features.git, terminal].find((f) => f && !f.enabled);
  const validation = caps.validation ?? {};
  // Each provider states its limits, and what it keeps, as whole sentences.
  const sentences = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
  const session = [...sentences(caps.session_limits), ...sentences(caps.persistence?.notes)];
  return (
    <div className="ks-scroll ks-welcome">
      <h1>KernelStudio</h1>
      <p className="ks-dim">
        {caps.display_name ?? "Notebook"} · runtime {info?.runtime ?? "…"} · package {info?.version ?? "…"}
      </p>
      <section>
        <h2>Start here</h2>
        <p className="ks-dim">
          Create a starter project, open a repository or browse your files. {terminal.enabled ? "Run code from the editor in a terminal." : "Terminal execution is disabled in this notebook."}
        </p>
        <div className="ks-welcome-actions">
          <button className="ks-btn primary" onClick={() => set({ activity: "templates", sidebarOpen: true })}><Icon name="templates" /> Create a starter project</button>
          <button className="ks-btn" onClick={() => openRepository()} disabled={!!noClone} title={noClone?.reason}><Icon name="git" /> Open a GitHub repository</button>
          <button className="ks-btn" onClick={() => set({ activity: "files", sidebarOpen: true })}><Icon name="files" /> Browse files</button>
          <button className="ks-btn" onClick={() => createTerminal()} disabled={!terminal.enabled} title={terminal.reason}><Icon name="terminal" /> New terminal</button>
        </div>
      </section>
      <section>
        <h2>More tools</h2>
        <div className="ks-welcome-actions">
          <button className="ks-btn" onClick={() => set({ agentsOpen: true })} disabled={!agents.enabled} title={agents.reason} aria-label="Coding agents"><Icon name="agents" /> Coding agents</button>
          <button className="ks-btn" onClick={() => set({ palette: "commands" })}>Command palette <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd></button>
        </div>
      </section>
      {validation.status && validation.status !== "validated" ? (
        <div className="ks-info-bar">
          <Icon name="info" />
          <div>
            {caps.display_name ?? "This platform"} support is{" "}
            <strong>{validation.status === "partial" ? "partially verified" : "not yet verified in a live session"}</strong>.
            {/* The record of what was checked is long: it is there for those who ask. */}
            {Array.isArray(validation.evidence) && validation.evidence.length ? (
              <details className="ks-guide"><summary>What was checked</summary>{validation.evidence.join(" ")}</details>
            ) : null}
          </div>
        </div>
      ) : null}
      {disabled.length ? (
        <section>
          <h2>Turned off in this notebook</h2>
          <ul>{disabled.map(([k, f]) => <li key={k}><strong>{k}</strong>: {f.reason ?? "disabled"}</li>)}</ul>
        </section>
      ) : null}
      {caps.known_incompatibilities?.length ? (
        <section>
          <h2>Good to know</h2>
          <ul>{caps.known_incompatibilities.map((t: string, i: number) => <li key={i}>{t}</li>)}</ul>
        </section>
      ) : null}
      {session.length ? (
        <section>
          <h2>Session and persistence</h2>
          <ul>{session.map((t, i) => <li key={i}>{t}</li>)}</ul>
        </section>
      ) : null}
      <section>
        <h2>Keyboard</h2>
        <table className="ks-table compact">
          <tbody>
            {[
              ["Ctrl+Shift+P", "Command palette"], ["Ctrl+P", "Go to file"], ["Ctrl+S", "Save"], ["Ctrl+F / Ctrl+H", "Find / replace in editor"],
              ["Ctrl+`", "Toggle terminal panel"], ["Ctrl+Shift+`", "New terminal"], ["Ctrl+B", "Toggle sidebar"], ["Ctrl+F5", "Run current file"], ["Ctrl+Shift+F5", "Run again"],
              ["Shift+Enter", "Run selection"], ["Ctrl+Shift+C / V", "Copy / paste in terminal"], ["Ctrl+W", "Close tab"],
            ].map(([k, d]) => <tr key={k}><td><kbd>{k}</kbd></td><td>{d}</td></tr>)}
          </tbody>
        </table>
        <p className="ks-dim">Inside notebooks some shortcuts may be taken by the notebook page first. Every action is also in the command palette.</p>
      </section>
    </div>
  );
}
