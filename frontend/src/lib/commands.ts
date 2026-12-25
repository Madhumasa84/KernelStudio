// Command registry shared by the palette and keyboard shortcuts.

import { closeTab, formatBuffer, save } from "./files";
import { feature, get, lineInputOn, rpc, set, type Activity } from "./store";
import { createTerminal } from "./terminals";

export interface Command {
  id: string;
  title: string;
  keys?: string;
  run: () => void | Promise<void>;
}

const show = (activity: Activity) => () => set({ activity, sidebarOpen: true });

let extra: Command[] = [];
export function registerCommands(cmds: Command[]) {
  extra = [...extra.filter((c) => !cmds.some((n) => n.id === c.id)), ...cmds];
}

export function commands(): Command[] {
  const active = get().activeTab;
  return [
    { id: "palette.files", title: "Go to file…", keys: "Ctrl+P", run: () => set({ palette: "files" }) },
    { id: "file.save", title: "Save", keys: "Ctrl+S", run: () => { if (active) void save(active); } },
    { id: "file.saveAll", title: "Save all", run: async () => { for (const t of get().tabs) if (t.dirty) await save(t.key); } },
    { id: "file.format", title: "Format document", keys: "Shift+Alt+F", run: () => { if (active) void formatBuffer(active); } },
    { id: "view.problems", title: "Show problems", keys: "Ctrl+Shift+M", run: () => set({ panelOpen: true, bottomTab: "problems" }) },
    { id: "tab.close", title: "Close tab", keys: "Ctrl+W", run: () => { if (active) void closeTab(active); } },
    { id: "term.new", title: "New terminal", keys: "Ctrl+Shift+`", run: () => void createTerminal() },
    { id: "term.lineInput", title: "Toggle terminal command line (type locally, send with Enter)", run: () => set((s) => ({ lineInput: !lineInputOn(s.lineInput), panelOpen: true, bottomTab: "terminal" })) },
    { id: "view.panel", title: "Toggle terminal panel", keys: "Ctrl+`", run: () => set((s) => ({ panelOpen: !s.panelOpen })) },
    { id: "view.sidebar", title: "Toggle sidebar", keys: "Ctrl+B", run: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })) },
    { id: "view.expanded", title: "Toggle expanded mode", keys: "Ctrl+Shift+F11", run: () => set((s) => ({ expanded: !s.expanded })) },
    { id: "view.files", title: "Show explorer", keys: "Ctrl+Shift+E", run: show("files") },
    { id: "view.search", title: "Search in files", keys: "Ctrl+Shift+F", run: show("search") },
    { id: "view.git", title: "Show source control", keys: "Ctrl+Shift+G", run: show("git") },
    { id: "view.models", title: "Show models", run: show("models") },
    { id: "view.data", title: "Show datasets", run: show("data") },
    { id: "view.experiments", title: "Show experiments", run: show("experiments") },
    { id: "view.processes", title: "Show processes", run: show("processes") },
    { id: "view.resources", title: "Show resources", run: show("resources") },
    { id: "view.workspace", title: "Export or restore workspace", run: show("workspace") },
    { id: "view.templates", title: "New project from template", run: show("templates") },
    ...(feature("agents").enabled ? [{ id: "view.agents", title: "Toggle coding agents panel", keys: "Ctrl+Alt+A", run: () => set((s) => ({ agentsOpen: !s.agentsOpen })) }] : []),
    { id: "view.settings", title: "Open settings", keys: "Ctrl+,", run: show("settings") },
    { id: "view.welcome", title: "Show welcome page", run: () => set((s) => ({ tabs: s.tabs.some((t) => t.key === "welcome") ? s.tabs : [...s.tabs, { key: "welcome", kind: "welcome", title: "Welcome" }], activeTab: "welcome" })) },
    { id: "session.restart", title: "Restart KernelStudio runtime", run: () => rpc().control("restart") },
    ...extra,
  ];
}

/** Match "Ctrl+Shift+P"-style descriptors against a keyboard event. */
export function matches(e: KeyboardEvent, keys: string): boolean {
  const parts = keys.split("+");
  const key = parts.pop()!;
  const want = { ctrl: parts.includes("Ctrl"), shift: parts.includes("Shift"), alt: parts.includes("Alt") };
  const ctrl = e.ctrlKey || e.metaKey;
  if (ctrl !== want.ctrl || e.shiftKey !== want.shift || e.altKey !== want.alt) return false;
  if (key === "`") return e.code === "Backquote";
  if (key === ",") return e.code === "Comma";
  if (/^F\d+$/.test(key)) return e.key === key;
  return e.key.toLowerCase() === key.toLowerCase();
}

/** Fuzzy subsequence score (higher is better), or -1 if no match. */
export function fuzzy(q: string, s: string): number {
  if (!q) return 0;
  const a = q.toLowerCase();
  const b = s.toLowerCase();
  let i = 0, score = 0, last = -2;
  for (let j = 0; j < b.length && i < a.length; j++) {
    if (b[j] === a[i]) {
      score += j === last + 1 ? 3 : 1;
      if (j === 0 || "/ _-.".includes(b[j - 1])) score += 2;
      last = j;
      i++;
    }
  }
  return i === a.length ? score - b.length * 0.01 : -1;
}
