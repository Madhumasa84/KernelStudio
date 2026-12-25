// xterm.js instances live outside React so switching tabs or panels never
// tears down a terminal. Output is written straight into xterm and
// acknowledged once xterm has parsed it, which drives the runtime's
// credit-based flow control: a terminal that floods output is throttled at
// the source instead of freezing the browser.

import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal, type ITheme } from "@xterm/xterm";
import { keyOf, save } from "./files";
import { runRequest } from "./run";
import { get, rpc, set, showError, toast, usesExchangeTransport, usesPullTransport, withConfirm, type TermInfo } from "./store";
import { TerminalInputBatcher } from "./terminalInputBatch";

export interface Entry {
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  host: HTMLDivElement;
  pendingAck: number;
  ackTimer?: ReturnType<typeof setTimeout>;
  resizeTimer?: ReturnType<typeof setTimeout>;
  inputBatcher?: TerminalInputBatcher;
}

const entries = new Map<number, Entry>();

function cssVar(name: string, fallback: string): string {
  const root = document.querySelector(".ks-root");
  const v = root ? getComputedStyle(root).getPropertyValue(name).trim() : "";
  return v || fallback;
}

export function termTheme(): ITheme {
  return {
    background: cssVar("--ks-term-bg", "#1e1e1e"),
    foreground: cssVar("--ks-term-fg", "#d4d4d4"),
    cursor: cssVar("--ks-term-fg", "#d4d4d4"),
    selectionBackground: cssVar("--ks-selection", "#264f78"),
  };
}

function info(t: any): TermInfo {
  return {
    id: t.id, name: t.name, kind: t.kind, pid: t.pid, meta: t.meta,
    running: t.state !== "exited",
    exit: t.state === "exited" ? { code: t.exit_code, signal: t.signal } : null,
  };
}

function upsert(t: TermInfo) {
  set((s) => {
    const exists = s.terms.some((x) => x.id === t.id);
    return { terms: exists ? s.terms.map((x) => (x.id === t.id ? { ...x, ...t } : x)) : [...s.terms, t] };
  });
}

function ack(id: number, e: Entry, n: number) {
  e.pendingAck += n;
  // Coalesce acks: one note per 16 KiB, or after 200 ms for a trickle. Every
  // message to the kernel costs a busy/idle status round, so typing must not
  // send an ack per echo; the runtime's 1 MiB window makes the delay harmless.
  if (e.pendingAck >= 16384) flushAck(id, e);
  else if (!e.ackTimer) e.ackTimer = setTimeout(() => flushAck(id, e), 200);
}

function flushAck(id: number, e: Entry) {
  clearTimeout(e.ackTimer);
  e.ackTimer = undefined;
  if (e.pendingAck > 0) {
    rpc().note("term.ack", { id, bytes: e.pendingAck });
    e.pendingAck = 0;
  }
}

function writeAcked(id: number, e: Entry, data: Uint8Array, done?: () => void) {
  const n = data.byteLength;
  e.term.write(data, () => {
    ack(id, e, n);
    done?.();
  });
}

/**
 * Replays recorded output at the sizes it was produced at (`sizes` is
 * `[offset, cols, rows][]` from the runtime). Shells and full-screen programs
 * lay out their output for the width they had, so replaying it at another
 * width garbles redrawn lines. xterm.js parses writes asynchronously while
 * resize() applies at once, so each resize waits for the previous write.
 */
export function replay(id: number, e: Entry, data: Uint8Array, sizes: unknown, done?: () => void) {
  const marks = (Array.isArray(sizes) ? sizes : []).filter(
    (m): m is [number, number, number] => Array.isArray(m) && m.length === 3 && m.every((x) => Number.isInteger(x) && x >= 0),
  );
  let pos = 0;
  let i = 0;
  const step = () => {
    while (i < marks.length && marks[i][0] <= pos) {
      const [, cols, rows] = marks[i++];
      if (cols >= 2 && rows >= 1 && (e.term.cols !== cols || e.term.rows !== rows)) e.term.resize(cols, rows);
    }
    const end = Math.min(i < marks.length ? marks[i][0] : data.byteLength, data.byteLength);
    if (pos >= data.byteLength) return done?.();
    const chunk = data.subarray(pos, end);
    pos = end;
    writeAcked(id, e, chunk, step);
  };
  step();
}

function ensure(id: number): Entry {
  let e = entries.get(id);
  if (e) return e;
  const st = get().settings;
  const term = new Terminal({
    fontFamily: st.fontFamily,
    fontSize: st.terminalFontSize,
    scrollback: st.scrollback,
    theme: termTheme(),
    allowProposedApi: false,
    convertEol: false,
    cursorBlink: false,
    // OSC 52 clipboard writes and other risky sequences are not enabled:
    // xterm.js ignores them without the clipboard addon.
    screenReaderMode: false,
    rightClickSelectsWord: true,
  });
  const fit = new FitAddon();
  const search = new SearchAddon();
  term.loadAddon(fit);
  term.loadAddon(search);
  const host = document.createElement("div");
  host.className = "ks-term-host";
  term.open(host);
  // Polling transports gather keys for 100 ms. An exchange sends the first
  // key at once and what is typed during its round trip with the next frame.
  const inputBatcher = usesPullTransport() && !usesExchangeTransport()
    ? new TerminalInputBatcher((data) => rpc().note("term.input", { id, data }))
    : undefined;
  // Never let terminal output open links or windows on its own.
  term.onData((d) => inputBatcher ? inputBatcher.push(d) : rpc().note("term.input", { id, data: d }));
  term.onBinary((d) => {
    inputBatcher?.flush();
    const bytes = Uint8Array.from(d, (c) => c.charCodeAt(0) & 0xff);
    rpc().note("term.input", { id }, bytes);
  });
  term.onTitleChange(() => {
    /* titles set by programs are untrusted; we don't display them */
  });
  term.attachCustomKeyEventHandler((ev) => {
    // Let the IDE handle its own shortcuts while focus is in a terminal.
    const mod = ev.ctrlKey || ev.metaKey;
    if (ev.type === "keydown" && mod && ev.shiftKey && (ev.key === "P" || ev.key === "p")) return false;
    if (ev.type === "keydown" && mod && ev.shiftKey && (ev.key === "C" || ev.key === "c")) {
      const sel = term.getSelection();
      if (sel) void navigator.clipboard?.writeText(sel).catch(() => {});
      return false;
    }
    if (ev.type === "keydown" && mod && ev.shiftKey && (ev.key === "V" || ev.key === "v")) {
      // Let the browser dispatch paste to xterm. Reading the clipboard here
      // as well would send the same command twice.
      return false;
    }
    return true;
  });
  e = { term, fit, search, host, pendingAck: 0, inputBatcher };
  entries.set(id, e);
  return e;
}

export function termEntry(id: number): Entry | undefined {
  return entries.get(id);
}

export function cancelPendingTerminalInput() {
  for (const e of entries.values()) e.inputBatcher?.cancel();
}

/** Mount a terminal into a container element and fit it. */
export function mount(id: number, container: HTMLElement) {
  const e = ensure(id);
  // A pane shows one terminal: replace whichever it showed before (appending
  // would stack the previous terminal above the new one in the same slot).
  if (e.host.parentElement !== container || container.childElementCount !== 1) container.replaceChildren(e.host);
  fitTerm(id);
}

export function fitTerm(id: number) {
  const e = entries.get(id);
  if (!e || !e.host.isConnected || e.host.clientWidth === 0) return;
  try {
    e.fit.fit();
  } catch {
    return;
  }
  clearTimeout(e.resizeTimer);
  e.resizeTimer = setTimeout(() => {
    rpc().call("term.resize", { id, cols: e.term.cols, rows: e.term.rows }).catch(() => {});
  }, 80);
}

export function focusTerm(id: number) {
  entries.get(id)?.term.focus();
}

export function applyTermSettings() {
  const st = get().settings;
  const theme = termTheme();
  for (const [id, e] of entries) {
    e.term.options.fontSize = st.terminalFontSize;
    e.term.options.fontFamily = st.fontFamily;
    e.term.options.theme = theme;
    fitTerm(id);
  }
}

// ---------------------------------------------------------------- lifecycle

export async function createTerminal(params: any = {}): Promise<number | null> {
  try {
    const e0 = { cols: 100, rows: 30, ...params };
    const t = await rpc().call("term.create", e0);
    ensure(t.id);
    upsert(info(t));
    set({ activeTerm: t.id, panelOpen: true, bottomTab: "terminal" });
    return t.id;
  } catch (e) {
    showError(e, "Cannot start terminal");
    return null;
  }
}

/** Run a workspace file in a terminal, as its run options say; an open, edited file is saved first. */
export async function runPath(root: string, path: string) {
  const key = keyOf(root, path);
  const open = get().tabs.find((t) => t.key === key);
  if (open?.dirty && !(await save(key))) return;
  let request;
  try {
    request = runRequest(root, path, get().runConfigs[key]);
  } catch (e) {
    if (open) set({ activeTab: key, runOptions: key });
    return showError(e, `The run options of ${path} are not valid`);
  }
  if ((await createTerminal(request)) != null) set({ lastRun: { root, path } });
}

/** Run the file that was run last, whichever file is in front. */
export async function runAgain() {
  // After the page was loaded again: the newest run that is still listed.
  const last = get().lastRun ?? [...get().terms].reverse().find((t) => t.meta?.run)?.meta.run;
  if (!last) return toast("Nothing has been run yet. Run a file first (Ctrl+F5).", "info");
  await runPath(last.root, last.path);
}

/** Show a terminal the runtime started for us (git remote ops, installs, agents). */
export function adoptTerminal(t: any) {
  if (!t || t.id == null) return;
  ensure(t.id);
  upsert(info(t));
  set({ activeTerm: t.id, panelOpen: true, bottomTab: "terminal" });
}

/** Call `then` once, with the exit code, when a terminal's process has ended. */
export function onTerminalExit(id: number, then: (code: number | null) => void) {
  let done = false;
  const finish = (code: number | null) => {
    if (done) return;
    done = true;
    off();
    then(code);
  };
  const off = rpc().on("term.exit", (p) => {
    if (p.id === id) finish(p.code ?? null);
  });
  // The process may have ended before this listener existed.
  rpc().call("term.list").then((r) => {
    const t = r.terminals.find((x: any) => x.id === id);
    if (!t || t.state === "exited") finish(t?.exit_code ?? null);
  }).catch(() => {});
}

export function sendInput(id: number, text: string) {
  const inputBatcher = entries.get(id)?.inputBatcher;
  if (inputBatcher) inputBatcher.push(text);
  else rpc().note("term.input", { id, data: text });
}

export async function closeTerminal(id: number) {
  entries.get(id)?.inputBatcher?.flush();
  try {
    const r = await withConfirm("term.close", { id }, "Close terminal?", "A program is still running in this terminal. It will be stopped.", {
      confirmLabel: "Stop and close",
    });
    if (r === null) return;
  } catch (e) {
    showError(e, "Closing terminal failed");
  }
  dispose(id);
}

function dispose(id: number) {
  const e = entries.get(id);
  if (e) {
    e.inputBatcher?.flush();
    flushAck(id, e);
    e.term.dispose();
    e.host.remove();
    entries.delete(id);
  }
  set((s) => {
    const terms = s.terms.filter((t) => t.id !== id);
    return {
      terms,
      activeTerm: s.activeTerm === id ? (terms[terms.length - 1]?.id ?? null) : s.activeTerm,
      splitTerm: s.splitTerm === id ? null : s.splitTerm,
    };
  });
}

export async function renameTerminal(id: number, name: string) {
  try {
    await rpc().call("term.rename", { id, name });
    upsert({ ...get().terms.find((t) => t.id === id)!, name });
  } catch (e) {
    showError(e, "Rename failed");
  }
}

/** Re-attach to every terminal the runtime knows (new view, reconnect). */
export async function syncTerminals() {
  try {
    const list = (await rpc().call("term.list")).terminals as any[];
    const known = new Set(list.map((t) => t.id));
    for (const id of Array.from(entries.keys())) if (!known.has(id)) dispose(id);
    set({ terms: list.map(info) });
    for (const t of list) {
      try {
        const res = await rpc().request("term.attach", { id: t.id });
        const e = ensure(t.id);
        e.term.reset();
        // Fitting to this pane afterwards resizes the PTY like any resize:
        // xterm.js reflows and the program redraws for the new size.
        replay(t.id, e, res.att ?? new Uint8Array(), res.r.sizes, () => fitTerm(t.id));
      } catch {
        /* ended meanwhile */
      }
    }
    const s = get();
    if (s.activeTerm == null || !known.has(s.activeTerm)) set({ activeTerm: list[list.length - 1]?.id ?? null });
  } catch (e) {
    showError(e, "Cannot list terminals");
  }
}

export function wireTerminalEvents() {
  const t = rpc();
  t.on("term.data", (p, att) => {
    if (!att) return;
    const e = entries.get(p.id) ?? ensure(p.id);
    writeAcked(p.id, e, att);
  });
  t.on("term.resync", (p, att) => {
    const e = entries.get(p.id) ?? ensure(p.id);
    e.term.reset();
    e.term.write("\x1b[2m[output was too fast; showing the most recent scrollback]\x1b[0m\r\n");
    replay(p.id, e, att ?? new Uint8Array(), p.sizes, () => fitTerm(p.id));
  });
  t.on("term.exit", (p) => {
    const cur = get().terms.find((x) => x.id === p.id);
    if (cur) upsert({ ...cur, running: false, exit: { code: p.code, signal: p.signal } });
    const e = entries.get(p.id);
    if (e) {
      const why = p.signal ? `signal ${p.signal}` : `code ${p.code}`;
      e.term.write(`\r\n\x1b[2m[process exited with ${why}]\x1b[0m\r\n`);
    }
  });
  t.on("agent.started", (p) => {
    if (p.terminal != null) {
      rpc().call("term.list").then((r) => {
        const x = r.terminals.find((y: any) => y.id === p.terminal);
        if (x) {
          ensure(x.id);
          upsert(info(x));
        }
      }).catch(() => {});
    }
  });
}

export function searchTerm(id: number, q: string, dir: "next" | "prev") {
  const e = entries.get(id);
  if (!e || !q) return false;
  return dir === "next" ? e.search.findNext(q) : e.search.findPrevious(q);
}
