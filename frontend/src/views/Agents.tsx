// Coding-agent manager. Agents run in their own native terminal UI with
// their own permission prompts; KernelStudio never adds bypass flags and
// never reads their private protocols.

import { useEffect, useState } from "react";
import { Empty, ErrorBox, FeatureGate, Icon, IconButton, PanelHeader, Spinner, useAsync } from "../components/common";
import { rpc, set, showError, toast, useStore, withConfirm } from "../lib/store";
import { adoptTerminal, closeTerminal } from "../lib/terminals";

export function AgentsPanel() {
  return (
    <div className="ks-agents">
      <PanelHeader title="Coding agents">
        <IconButton icon="close" label="Hide agents panel" onClick={() => set({ agentsOpen: false })} />
      </PanelHeader>
      <FeatureGate name="agents"><AgentsInner /></FeatureGate>
    </div>
  );
}

function AgentsInner() {
  const [refresh, setRefresh] = useState(0);
  const { data, error, loading, reload } = useAsync(() => rpc().call("agents.list", { refresh: refresh > 0 }, undefined, 60_000), [refresh]);
  const terms = useStore((s) => s.terms);
  const rs = (useStore((s) => s.info?.welcome?.roots) as any[] | undefined) ?? [];
  const writable = rs.filter((r) => r.writable);
  const [root, setRoot] = useState<string>("");
  const [dir, setDir] = useState("");
  const [useWorktree, setUseWorktree] = useState(false);
  const [branch, setBranch] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    if (!root && writable[0]) setRoot(writable[0].id);
  }, [root, writable]);

  useEffect(() => {
    const off1 = rpc().on("agent.exited", () => reload());
    const off2 = rpc().on("term.exit", (p) => {
      // An install terminal finished: re-detect versions.
      const t = terms.find((x) => x.id === p.id);
      if (t?.kind === "install") setRefresh((n) => n + 1);
    });
    return () => { off1(); off2(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terms]);

  if (loading && !data) return <div className="ks-center"><Spinner label="Detecting agents" /></div>;
  if (error) return <ErrorBox error={error} onRetry={reload} />;

  const sessions = terms.filter((t) => t.kind === "agent");

  const launch = async (a: any) => {
    try {
      const params: any = { agent: a.id, cwd: { root, path: dir } };
      if (useWorktree) {
        if (!branch.trim()) return toast("Enter a branch name for the worktree.", "error");
        params.worktree = { branch: branch.trim() };
      }
      const t = await rpc().call("agents.launch", params, undefined, 60_000);
      adoptTerminal(t);
      toast(`${a.name} started${useWorktree ? ` in a worktree on ${branch}` : ""}`, "success");
    } catch (e) {
      showError(e, `Cannot start ${a.name}`);
    }
  };

  const install = async (a: any) => {
    try {
      const r = await withConfirm("agents.install", { agent: a.id }, `Install ${a.name}?`,
        `This runs:\n\n${a.install?.display}\n\nin a terminal. It downloads software from the internet; you can stop it at any time.`,
        { danger: false, confirmLabel: "Install" });
      if (r) adoptTerminal(r.terminal);
    } catch (e) {
      showError(e, `Install of ${a.name} failed`);
    }
  };

  return (
    <div className="ks-scroll">
      <div className="ks-form">
        <label>Workspace
          <select value={root} onChange={(e) => setRoot(e.target.value)}>
            {writable.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
        </label>
        <label>Folder <input value={dir} onChange={(e) => setDir(e.target.value)} placeholder="(top folder)" /></label>
        <label className="ks-check"><input type="checkbox" checked={useWorktree} onChange={(e) => setUseWorktree(e.target.checked)} /> Work on a separate Git branch (worktree)</label>
        {useWorktree ? <label>Branch <input value={branch} onChange={(e) => setBranch(e.target.value)} placeholder="agent/feature-x" /></label> : null}
        {useWorktree ? <p className="ks-dim">The agent gets its own folder next to the repository. Review and merge its branch yourself; nothing is merged automatically.</p> : null}
      </div>

      <h3 className="ks-subhead">Sessions</h3>
      {!sessions.length ? <p className="ks-dim ks-pad">No agent is running.</p> : sessions.map((s) => (
        <div key={s.id} className="ks-list-row">
          <span className={`ks-status-dot ${s.running ? "ok" : "off"}`} />
          <button className="ks-link ks-ellipsis" onClick={() => set({ activeTerm: s.id, panelOpen: true, bottomTab: "terminal" })}>{s.name}</button>
          <span className="ks-dim ks-ellipsis" title={s.meta?.cwd}>{s.meta?.worktree?.branch ?? ""}</span>
          <IconButton icon="refresh" label="Restart" onClick={async () => {
            try { adoptTerminal(await rpc().call("agents.restart", { terminal: s.id }, undefined, 60_000)); } catch (e) { showError(e, "Restart failed"); }
          }} />
          <IconButton icon="stop" label="Stop" danger onClick={() => closeTerminal(s.id)} />
        </div>
      ))}

      <h3 className="ks-subhead">Available agents <IconButton icon="refresh" label="Detect again" onClick={() => setRefresh((n) => n + 1)} /></h3>
      {data.node ? <p className="ks-dim ks-pad">Node.js {data.node}{data.npm ? "" : " (npm not found)"}</p> : <p className="ks-dim ks-pad">Node.js was not found; npm-based agents need it to install.</p>}
      {!data.agents?.length ? <Empty>No agents configured.</Empty> : data.agents.map((a: any) => (
        <div key={a.id} className="ks-agent-card">
          <div className="ks-agent-head">
            <strong>{a.name}</strong>
            {a.installed ? <span className="ks-badge ok">{a.version ?? "installed"}</span> : <span className="ks-badge">not installed</span>}
            {a.custom ? <span className="ks-badge">custom</span> : null}
            <span className="ks-spacer" />
            {a.installed ? (
              <button className="ks-btn small primary" onClick={() => launch(a)} disabled={!root}><Icon name="play" size={12} /> Launch</button>
            ) : a.install ? (
              <button className="ks-btn small" onClick={() => install(a)}>Install…</button>
            ) : null}
          </div>
          <p className="ks-dim">{a.description}</p>
          <button className="ks-link" aria-expanded={open === a.id} onClick={() => setOpen(open === a.id ? null : a.id)}>Sign-in help</button>
          {open === a.id ? (
            <div className="ks-agent-auth">
              <p>{a.auth}</p>
              {a.install ? <p className="ks-dim">Install command: <code>{a.install.display}</code></p> : null}
              {a.docs ? <p><a href={a.docs} target="_blank" rel="noopener noreferrer">Official documentation</a></p> : null}
              <p className="ks-dim">Sign in inside the agent's own terminal. Credentials stay where the agent stores them and are never included in workspace exports.</p>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}
