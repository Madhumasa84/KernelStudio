import { useEffect, useRef, useState } from "react";
import { Empty, FeatureGate, Icon, IconButton } from "../components/common";
import { openFile } from "../lib/files";
import { problemCounts } from "../lib/problems";
import { lineInputOn, prompt, set, useStore, type TermInfo } from "../lib/store";
import { closeTerminal, createTerminal, fitTerm, focusTerm, mount, renameTerminal, runPath, searchTerm, sendInput } from "../lib/terminals";

export function BottomPanel() {
  const tab = useStore((s) => s.bottomTab);
  const found = problemCounts(useStore((s) => s.problems));
  const count = found.errors + found.warnings;
  return (
    <div className="ks-bottom">
      <div className="ks-bottom-tabs" role="tablist" aria-label="Panel">
        <button role="tab" aria-selected={tab === "terminal"} className={tab === "terminal" ? "active" : ""} onClick={() => set({ bottomTab: "terminal" })}>Terminal</button>
        <button role="tab" aria-selected={tab === "problems"} className={tab === "problems" ? "active" : ""} onClick={() => set({ bottomTab: "problems" })}>
          Problems{count ? <span className={`ks-badge ${found.errors ? "err" : "warn"}`}>{count}</span> : null}
        </button>
        <button role="tab" aria-selected={tab === "output"} className={tab === "output" ? "active" : ""} onClick={() => set({ bottomTab: "output" })}>Output</button>
        <span className="ks-spacer" />
        <IconButton icon="close" label="Hide panel" onClick={() => set({ panelOpen: false })} />
      </div>
      <div className="ks-bottom-body">{tab === "terminal" ? <FeatureGate name="terminal"><Terminals /></FeatureGate> : tab === "problems" ? <Problems /> : <Output />}</div>
    </div>
  );
}

function Terminals() {
  const terms = useStore((s) => s.terms);
  const active = useStore((s) => s.activeTerm);
  const split = useStore((s) => s.splitTerm);
  const lineInput = lineInputOn(useStore((s) => s.lineInput));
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
          {cur?.meta?.run ? <IconButton icon="refresh" label={`Run ${cur.meta.run.path} again`} onClick={() => runPath(cur.meta.run.root, cur.meta.run.path)} /> : null}
          <IconButton icon="split" label={split != null ? "Unsplit" : "Split: show another terminal beside this one"} active={split != null}
            disabled={terms.length < 2 && split == null}
            onClick={() => {
              if (split != null) return set({ splitTerm: null });
              const other = terms.find((t) => t.id !== active);
              if (other) set({ splitTerm: other.id });
            }} />
          <IconButton icon="search" label="Find in terminal" active={search != null} onClick={() => setSearch(search == null ? "" : null)} />
          <IconButton icon="lineInput" label="Command line: type a command locally, send it with Enter" active={lineInput} onClick={() => set({ lineInput: !lineInput })} />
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
            {cur ? <TermPane term={cur} lineInput={lineInput} /> : null}
            {split != null && split !== active ? (() => { const t = terms.find((x) => x.id === split); return t ? <TermPane term={t} lineInput={lineInput} /> : null; })() : null}
          </div>
        )}
      </div>
    </div>
  );
}

function TermPane({ term, lineInput }: { term: TermInfo; lineInput: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const panelHeight = useStore((s) => s.panelHeight);
  const fontSize = useStore((s) => s.settings.terminalFontSize);
  const compose = lineInput && term.running;
  useEffect(() => {
    if (!host.current) return;
    mount(term.id, host.current);
    const ro = new ResizeObserver(() => fitTerm(term.id));
    ro.observe(host.current);
    return () => ro.disconnect();
  }, [term.id]);
  // With a command line, that has the focus; clicking the terminal moves it there.
  useEffect(() => { if (!compose) focusTerm(term.id); }, [term.id, compose]);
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
      {compose ? <CommandLine term={term} /> : null}
    </div>
  );
}

/**
 * A line typed here goes to the terminal when Enter is pressed. Typing is
 * local, so it does not wait for the notebook's widget link the way each key
 * typed in the terminal itself does. Up and Down recall earlier lines;
 * Ctrl+C on an empty line interrupts the running program.
 */
export function CommandLine({ term }: { term: TermInfo }) {
  // A pane can switch shells without unmounting. Never send its draft to another shell.
  return <TerminalInput key={term.id} term={term} />;
}

function TerminalInput({ term }: { term: TermInfo }) {
  const sentLines = useRef<string[]>([]).current;
  const [text, setText] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const back = useRef(0); // how many lines back in sentLines; 0 is the draft
  const draft = useRef("");
  useEffect(() => input.current?.focus(), [term.id]);
  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      sendInput(term.id, `${text}\r`);
      if (text.trim() && sentLines[sentLines.length - 1] !== text) {
        sentLines.push(text);
        if (sentLines.length > 100) sentLines.shift();
      }
      back.current = 0;
      setText("");
    } else if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      const to = back.current + (e.key === "ArrowUp" ? 1 : -1);
      if (to < 0 || to > sentLines.length) return;
      e.preventDefault();
      if (back.current === 0) draft.current = text;
      back.current = to;
      setText(to === 0 ? draft.current : sentLines[sentLines.length - to]);
    } else if (e.key === "c" && e.ctrlKey && !text) {
      e.preventDefault();
      sendInput(term.id, "\x03");
    }
  };
  return (
    <div className="ks-term-compose" onClick={(e) => { e.stopPropagation(); set({ activeTerm: term.id }); }}
      title="Sent to the terminal when you press Enter. Click the terminal to type in it directly: full-screen programs, passwords, Tab completion.">
      <span aria-hidden="true">›</span>
      <input ref={input} value={text} aria-label={`Command line for ${term.name}`} placeholder="Type a command, press Enter to send it"
        autoComplete="off" autoCapitalize="off" autoCorrect="off" spellCheck={false}
        onChange={(e) => { back.current = 0; setText(e.target.value); }} onKeyDown={onKeyDown} />
    </div>
  );
}

/** What the linter and the language server found in the open files; a row goes to its place in the editor. */
export function Problems() {
  const files = Object.entries(useStore((s) => s.problems)).filter(([, f]) => f.items.length || f.note);
  const on = useStore((s) => s.settings.lint || s.settings.languageServer);
  if (!files.length) {
    return <div className="ks-problems ks-dim">{on
      ? "No problems in the open files. Python files are checked with ruff when they are opened and saved, and by an installed language server while you type."
      : "Checking files for problems is turned off in Settings."}</div>;
  }
  return (
    <div className="ks-problems">
      {files.map(([key, f]) => (
        <section key={key} aria-label={f.path}>
          <h4>{f.path}{f.items.length ? <span className="ks-badge">{f.items.length}{f.truncated ? "+" : ""}</span> : null}</h4>
          {f.note ? <p className="ks-dim">{f.note}</p> : null}
          {f.items.map((p, i) => (
            <button key={i} className={`ks-problem ${p.severity}`} onClick={() => openFile(f.root, f.path, { line: p.line, col: p.col })}>
              <Icon name={p.severity === "error" ? "error" : "warn"} size={13} title={p.severity} />
              <span className="ks-problem-text">{p.message}</span>
              <span className="ks-dim">{[p.source, p.code].filter(Boolean).join(" ")} · Ln {p.line}, Col {p.col}</span>
            </button>
          ))}
        </section>
      ))}
    </div>
  );
}

function Output() {
  const out = useStore((s) => s.output);
  const end = useRef<HTMLDivElement>(null);
  // A block body: what an effect returns is called as its cleanup, and in
  // current browsers scrollIntoView returns a Promise.
  useEffect(() => {
    end.current?.scrollIntoView?.({ block: "end" });
  }, [out.length]);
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
