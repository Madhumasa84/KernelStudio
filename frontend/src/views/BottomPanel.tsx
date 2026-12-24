import { useEffect, useRef, useState } from "react";
import { Empty, FeatureGate, Icon, IconButton } from "../components/common";
import { prompt, set, useStore, type TermInfo } from "../lib/store";
import { closeTerminal, createTerminal, fitTerm, focusTerm, mount, renameTerminal, searchTerm } from "../lib/terminals";

export function BottomPanel() {
  const tab = useStore((s) => s.bottomTab);
  return (
    <div className="ks-bottom">
      <div className="ks-bottom-tabs" role="tablist" aria-label="Panel">
        <button role="tab" aria-selected={tab === "terminal"} className={tab === "terminal" ? "active" : ""} onClick={() => set({ bottomTab: "terminal" })}>Terminal</button>
        <button role="tab" aria-selected={tab === "output"} className={tab === "output" ? "active" : ""} onClick={() => set({ bottomTab: "output" })}>Output</button>
        <span className="ks-spacer" />
        <IconButton icon="close" label="Hide panel" onClick={() => set({ panelOpen: false })} />
      </div>
      <div className="ks-bottom-body">{tab === "terminal" ? <FeatureGate name="terminal"><Terminals /></FeatureGate> : <Output />}</div>
    </div>
  );
}

function Terminals() {
  const terms = useStore((s) => s.terms);
  const active = useStore((s) => s.activeTerm);
  const split = useStore((s) => s.splitTerm);
  const [search, setSearch] = useState<string | null>(null);
  const cur = terms.find((t) => t.id === active) ?? null;
  return (
    <div className="ks-terminals">
      <div className="ks-term-list" role="tablist" aria-label="Terminals">
        {terms.map((t) => (
          <div key={t.id} role="tab" aria-selected={t.id === active} tabIndex={0}
            className={`ks-term-item${t.id === active ? " active" : ""}${t.id === split ? " split" : ""}`}
            onClick={() => set({ activeTerm: t.id })} onKeyDown={(e) => e.key === "Enter" && set({ activeTerm: t.id })}
            onDoubleClick={async () => { const n = await prompt("Rename terminal", t.name); if (n) void renameTerminal(t.id, n); }}
            title={`${t.name} (pid ${t.pid ?? "?"})`}>
            <span className={`ks-status-dot ${t.running ? "ok" : "off"}`} aria-label={t.running ? "running" : "exited"} />
            <span className="ks-term-name">{t.kind === "agent" ? "🤖 " : ""}{t.name}</span>
            <button className="ks-tab-close" aria-label={`Close ${t.name}`} onClick={(e) => { e.stopPropagation(); void closeTerminal(t.id); }}><Icon name="close" size={12} /></button>
          </div>
        ))}
        <div className="ks-term-list-actions">
          <IconButton icon="plus" label="New terminal (Ctrl+Shift+`)" onClick={() => createTerminal()} />
          <IconButton icon="split" label={split != null ? "Unsplit" : "Split: show another terminal beside this one"} active={split != null}
            disabled={terms.length < 2 && split == null}
            onClick={() => {
              if (split != null) return set({ splitTerm: null });
              const other = terms.find((t) => t.id !== active);
              if (other) set({ splitTerm: other.id });
            }} />
          <IconButton icon="search" label="Find in terminal" active={search != null} onClick={() => setSearch(search == null ? "" : null)} />
        </div>
      </div>
      <div className="ks-term-main">
        {search != null && cur ? (
          <div className="ks-term-search">
            <input autoFocus aria-label="Find in terminal" value={search} placeholder="Find" onChange={(e) => { setSearch(e.target.value); searchTerm(cur.id, e.target.value, "next"); }}
              onKeyDown={(e) => { if (e.key === "Enter") searchTerm(cur.id, search, e.shiftKey ? "prev" : "next"); if (e.key === "Escape") setSearch(null); }} />
            <IconButton icon="chevronDown" label="Next match" onClick={() => searchTerm(cur.id, search, "next")} />
            <IconButton icon="close" label="Close find" onClick={() => setSearch(null)} />
          </div>
        ) : null}
        {!terms.length ? (
          <Empty><button className="ks-btn" onClick={() => createTerminal()}><Icon name="terminal" /> Start a terminal</button></Empty>
        ) : (
          <div className="ks-term-panes">
            {cur ? <TermPane term={cur} /> : null}
            {split != null && split !== active ? (() => { const t = terms.find((x) => x.id === split); return t ? <TermPane term={t} /> : null; })() : null}
          </div>
        )}
      </div>
    </div>
  );
}

function TermPane({ term }: { term: TermInfo }) {
  const host = useRef<HTMLDivElement>(null);
  const panelHeight = useStore((s) => s.panelHeight);
  const fontSize = useStore((s) => s.settings.terminalFontSize);
  useEffect(() => {
    if (!host.current) return;
    mount(term.id, host.current);
    focusTerm(term.id);
    const ro = new ResizeObserver(() => fitTerm(term.id));
    ro.observe(host.current);
    return () => ro.disconnect();
  }, [term.id]);
  useEffect(() => fitTerm(term.id), [panelHeight, fontSize, term.id]);
  return (
    <div className="ks-term-pane" onClick={() => { set({ activeTerm: term.id }); focusTerm(term.id); }}>
      {!term.running ? (
        <div className="ks-term-exited">
          Exited {term.exit?.signal ? `by signal ${term.exit.signal}` : `with code ${term.exit?.code ?? "?"}`}.
          <button className="ks-link" onClick={() => closeTerminal(term.id)}>Close</button>
        </div>
      ) : null}
      <div className="ks-term-slot" ref={host} />
    </div>
  );
}

function Output() {
  const out = useStore((s) => s.output);
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: "end" }), [out.length]);
  return (
    <div className="ks-output" role="log" aria-live="polite">
      {out.map((o, i) => (
        <div key={i} className={o.level === "error" ? "error" : ""}><span className="ks-dim">{new Date(o.ts).toLocaleTimeString()}</span> {o.text}</div>
      ))}
      {!out.length ? <div className="ks-dim">Messages from KernelStudio appear here.</div> : null}
      <div ref={end} />
    </div>
  );
}
