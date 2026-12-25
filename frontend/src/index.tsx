// anywidget entry point.
//
// Only one view per page is live at a time: module state (store, transport,
// terminals) is shared by every view of this module, so rendering a new view
// parks the previous one behind a "Use it here" button. Across browser tabs
// the kernel-side relay arbitrates the same way.

import "@xterm/xterm/css/xterm.css";
import { createRoot, type Root } from "react-dom/client";
import { App } from "./App";
import { onFsChanged } from "./lib/files";
import { wireLanguageServers } from "./lib/lsp";
import { startResources } from "./lib/resources";
import { loadSettings, log, set, setTransport } from "./lib/store";
import { ownSubshell } from "./lib/subshell";
import { cancelPendingTerminalInput, syncTerminals, wireTerminalEvents } from "./lib/terminals";
import { Transport, type WidgetModel } from "./lib/transport";
import "./styles.css";
import { onTreeChanged } from "./views/Explorer";
import { openRepository } from "./views/Git";
import { wireJobEvents } from "./views/Hub";

interface Live {
  el: HTMLElement;
  root: Root;
  transport: Transport;
  dispose: () => void;
}

let live: Live | null = null;

function park(l: Live, model: WidgetModel) {
  l.dispose();
  l.el.replaceChildren();
  const box = document.createElement("div");
  box.className = "ks-parked";
  const p = document.createElement("p");
  p.textContent = "KernelStudio is open in a newer output cell.";
  const b = document.createElement("button");
  b.textContent = "Use it here";
  b.onclick = () => mount(model, l.el, true);
  box.append(p, b);
  l.el.appendChild(box);
}

function mount(model: WidgetModel, el: HTMLElement, takeover = false): () => void {
  if (live && live.el !== el) park(live, model);
  else if (live) live.dispose();
  el.replaceChildren();
  const host = document.createElement("div");
  host.className = "ks-host";
  el.appendChild(host);

  const transport = new Transport(model);
  if (takeover) transport.hello(true);
  setTransport(transport);
  set({ conn: transport.state, info: { ...transport.info }, terms: [], activeTerm: null, splitTerm: null });

  const offs: (() => void)[] = [];
  offs.push(transport.onState((st) => {
    set({ conn: st });
    if (st === "closed") setTimeout(() => transport.hello(), 700);
  }));
  wireTerminalEvents();
  wireJobEvents();
  wireLanguageServers();
  let repoOffered = false;
  offs.push(transport.on("session.welcome", (info) => {
    set({ info: { ...info } });
    if (info.alive !== false) {
      void syncTerminals();
      void loadSettings();
      startResources();
      // launch(repo=...): once per rendering, however often it reattaches.
      if (typeof info.repo === "string" && !repoOffered) {
        repoOffered = true;
        void openRepository(info.repo, true);
      }
    }
  }));
  offs.push(transport.on("fs.changed", (p) => {
    onTreeChanged(p.changes ?? []);
    void onFsChanged(p.changes ?? []);
  }));
  offs.push(transport.on("protocol.error", (p) => log(`Protocol error: ${p?.message ?? JSON.stringify(p)}`, "error")));
  const onInfo = () => {
    const info = model.get("info") || {};
    if (info.alive && info.session !== transport.info?.session) transport.hello();
    else if (!info.alive) set({ conn: "closed" });
  };
  model.on("change:info", onInfo);

  const root = createRoot(host);
  const height = Number(model.get("height")) || 720;
  root.render(<App height={height} />);

  const l: Live = {
    el, root, transport,
    dispose: () => {
      cancelPendingTerminalInput();
      offs.forEach((f) => f());
      model.off("change:info", onInfo);
      root.unmount();
      transport.dispose();
      setTransport(null);
      if (live === l) live = null;
    },
  };
  live = l;
  return () => l.dispose();
}

/** How long a view waits for the kernel to open the widget's subshell. */
const SUBSHELL_WAIT_MS = 1000;

export default {
  async render({ model, el }: { model: WidgetModel; el: HTMLElement }) {
    // Before the first message, so that it already goes where the rest will.
    const subshell = ownSubshell(model);
    const late = new Promise<"late">((resolve) => setTimeout(resolve, SUBSHELL_WAIT_MS, "late"));
    const waited = await Promise.race([subshell, late]);
    const dispose = mount(model, el);
    // The kernel was too slow, and the view has said hello on the main shell.
    // Saying it again through the subshell makes ipykernel 7.4 send the
    // widget's later messages there (docs/IPYKERNEL_LATENCY.md).
    if (waited === "late") void subshell.then((opened) => opened && live?.el === el && live.transport.hello());
    return dispose;
  },
};
