import { create } from "zustand";
import type { FileProblems } from "./problems";
import { isConfigured, readConfigs, type RunConfig } from "./run";
import type { ConnState, Transport } from "./transport";
import { RpcError, errorText } from "./transport";

export type Activity =
  | "files"
  | "search"
  | "git"
  | "models"
  | "data"
  | "experiments"
  | "processes"
  | "resources"
  | "workspace"
  | "templates"
  | "settings";

export interface Settings {
  theme: "auto" | "dark" | "light";
  editorFontSize: number;
  terminalFontSize: number;
  fontFamily: string;
  autosave: boolean;
  autosaveDelay: number;
  tabSize: number;
  wordWrap: boolean;
  scrollback: number;
  /** Check files with the installed linter when they are opened and saved. */
  lint: boolean;
  /** Format with the installed formatter on Save (not on autosave). */
  formatOnSave: boolean;
  /** Use an installed Python language server for the open files. */
  languageServer: boolean;
  /** Which server to install has been said, once. */
  languageServerHint: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  theme: "auto",
  editorFontSize: 13,
  terminalFontSize: 13,
  fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace",
  autosave: true,
  autosaveDelay: 1500,
  tabSize: 4,
  wordWrap: false,
  scrollback: 5000,
  lint: true,
  formatOnSave: false,
  languageServer: true,
  languageServerHint: false,
};

export type TabKind = "file" | "diff" | "image" | "video" | "markdown" | "table" | "notebook" | "chart" | "welcome" | "text";

export interface Tab {
  key: string;
  kind: TabKind;
  title: string;
  root?: string;
  path?: string;
  dirty?: boolean;
  readOnly?: boolean;
  data?: any;
  /** Set when the file changed on disk while the buffer had unsaved edits. */
  conflict?: string | null;
}

export interface TermInfo {
  id: number;
  name: string;
  kind: string;
  running: boolean;
  pid?: number;
  meta?: any;
  exit?: { code?: number | null; signal?: string | null } | null;
}

export interface Toast {
  id: number;
  level: "info" | "error" | "success";
  text: string;
}

export interface DialogSpec {
  kind: "confirm" | "prompt";
  title: string;
  body?: string;
  danger?: boolean;
  confirmLabel?: string;
  value?: string;
  placeholder?: string;
  resolve: (v: string | boolean | null) => void;
}

interface State {
  conn: ConnState;
  info: any;
  activity: Activity;
  sidebarOpen: boolean;
  sidebarWidth: number;
  panelOpen: boolean;
  panelHeight: number;
  agentsOpen: boolean;
  agentsWidth: number;
  expanded: boolean;
  narrow: boolean;
  tabs: Tab[];
  activeTab: string | null;
  terms: TermInfo[];
  activeTerm: number | null;
  splitTerm: number | null;
  /** The command line under a terminal; null follows the transport (see lineInputOn). */
  lineInput: boolean | null;
  bottomTab: "terminal" | "problems" | "output";
  /** What the linter and the language server found, by open file (the tab's key). */
  problems: Record<string, FileProblems>;
  /** How Run starts a file, by the file's key; only files that were given options. */
  runConfigs: Record<string, RunConfig>;
  /** The file that was run last, for "Run again". */
  lastRun: { root: string; path: string } | null;
  /** The file (its key) whose run options are shown under the editor toolbar. */
  runOptions: string | null;
  output: { ts: number; level: "info" | "error"; text: string }[];
  toasts: Toast[];
  dialog: DialogSpec | null;
  palette: null | "commands" | "files";
  settings: Settings;
  cursor: { line: number; col: number } | null;
  branch: string | null;
  sample: any | null;
  explorerRoot: string | null;
}

export const useStore = create<State>(() => ({
  conn: "connecting",
  info: {},
  activity: "files",
  sidebarOpen: true,
  sidebarWidth: 260,
  panelOpen: true,
  panelHeight: 240,
  agentsOpen: false,
  agentsWidth: 320,
  expanded: false,
  narrow: false,
  tabs: [{ key: "welcome", kind: "welcome", title: "Welcome" }],
  activeTab: "welcome",
  terms: [],
  activeTerm: null,
  splitTerm: null,
  lineInput: null,
  bottomTab: "terminal",
  problems: {},
  runConfigs: {},
  lastRun: null,
  runOptions: null,
  output: [],
  toasts: [],
  dialog: null,
  palette: null,
  settings: DEFAULT_SETTINGS,
  cursor: null,
  branch: null,
  sample: null,
  explorerRoot: null,
}));

export const set = useStore.setState;
export const get = useStore.getState;

// ---------------------------------------------------------------- transport

let transport: Transport | null = null;
export function setTransport(t: Transport | null) {
  transport = t;
}
export function rpc(): Transport {
  if (!transport) throw new Error("not connected");
  return transport;
}

export function usesPullTransport(): boolean {
  return transport?.usesPullTransport ?? false;
}

export function usesExchangeTransport(): boolean {
  return transport?.usesExchange ?? false;
}

/**
 * Whether terminals show a command line that is sent with Enter. Unless the
 * user chose, it is shown where every key typed in the terminal itself takes
 * a round trip of the notebook's widget link to echo (Kaggle).
 */
export function lineInputOn(chosen: boolean | null = get().lineInput): boolean {
  return chosen ?? usesExchangeTransport();
}

// ---------------------------------------------------------------- features

/** Feature gate from the provider: {enabled, reason}. */
export function feature(name: string): { enabled: boolean; reason?: string } {
  const f = get().info?.welcome?.features?.[name] ?? get().info?.capabilities?.features?.[name];
  if (!f) return { enabled: true };
  return { enabled: f.enabled !== false, reason: f.reason ?? undefined };
}

export function roots(): { id: string; label: string; path: string; writable: boolean }[] {
  return get().info?.welcome?.roots ?? [];
}

export function primaryRoot(): string {
  const r = roots();
  return (r.find((x) => x.writable) ?? r[0])?.id ?? "work";
}

// ---------------------------------------------------------------- feedback

let toastId = 0;
export function toast(text: string, level: Toast["level"] = "info") {
  const id = ++toastId;
  set((s) => ({ toasts: [...s.toasts.slice(-4), { id, level, text }] }));
  setTimeout(() => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })), level === "error" ? 9000 : 4000);
  log(text, level === "error" ? "error" : "info");
}

export function log(text: string, level: "info" | "error" = "info") {
  set((s) => ({ output: [...s.output.slice(-999), { ts: Date.now(), level, text }] }));
}

export function showError(e: unknown, context?: string) {
  toast((context ? `${context}: ` : "") + errorText(e), "error");
}

export function confirm(title: string, body?: string, opts: { danger?: boolean; confirmLabel?: string } = {}): Promise<boolean> {
  return new Promise((resolve) =>
    set({ dialog: { kind: "confirm", title, body, ...opts, resolve: (v) => resolve(Boolean(v)) } }),
  );
}

export function prompt(title: string, value = "", placeholder = "", body?: string): Promise<string | null> {
  return new Promise((resolve) =>
    set({ dialog: { kind: "prompt", title, body, value, placeholder, resolve: (v) => resolve(typeof v === "string" ? v : null) } }),
  );
}

/**
 * Run a request; if the runtime answers `confirmation_required`, ask the
 * user and repeat it with `confirm: true`.
 */
export async function withConfirm<T = any>(
  m: string,
  p: any,
  title: string,
  body?: string,
  opts: { danger?: boolean; confirmLabel?: string; timeoutMs?: number } = {},
): Promise<T | null> {
  try {
    return await rpc().call<T>(m, p, undefined, opts.timeoutMs);
  } catch (e) {
    if (e instanceof RpcError && e.code === "confirmation_required") {
      const ok = await confirm(title, body ?? e.message, { danger: opts.danger ?? true, confirmLabel: opts.confirmLabel });
      if (!ok) return null;
      return await rpc().call<T>(m, { ...p, confirm: true }, undefined, opts.timeoutMs);
    }
    throw e;
  }
}

// ---------------------------------------------------------------- settings

export async function loadSettings() {
  try {
    const r = await rpc().call("settings.get");
    const ui = r.settings?.ui ?? {};
    set({ settings: { ...DEFAULT_SETTINGS, ...ui }, runConfigs: readConfigs(r.settings?.run) });
  } catch {
    /* defaults */
  }
}

let writes: Promise<unknown> = Promise.resolve();
/**
 * Change the stored settings. The runtime keeps them as one document, so a
 * change is read, modify, write: one at a time, or two kinds of change made
 * together would overwrite each other.
 */
export function storeSettings(change: (cur: any) => any): Promise<void> {
  const done = writes.then(async () => {
    const cur = (await rpc().call("settings.get")).settings ?? {};
    await rpc().call("settings.set", { settings: change(cur) });
  });
  writes = done.catch(() => {});
  return done;
}

/** Store one part of the settings a moment after the last change to it. */
function storeSoon(part: "ui" | "run", value: () => unknown, failed: string) {
  clearTimeout(saveTimers[part]);
  saveTimers[part] = setTimeout(() => {
    storeSettings((cur) => ({ ...cur, [part]: value() })).catch((e) => showError(e, failed));
  }, 500);
}
const saveTimers: Record<string, ReturnType<typeof setTimeout> | undefined> = {};

export function updateSettings(patch: Partial<Settings>) {
  set((s) => ({ settings: { ...s.settings, ...patch } }));
  storeSoon("ui", () => get().settings, "Saving settings failed");
}

/** Keep how Run starts a file (its key); an empty configuration forgets it. */
export function setRunConfig(key: string, c: RunConfig) {
  set((s) => {
    const { [key]: _old, ...rest } = s.runConfigs;
    return { runConfigs: isConfigured(c) ? { ...rest, [key]: c } : rest };
  });
  storeSoon("run", () => get().runConfigs, "Saving the run options failed");
}

// ---------------------------------------------------------------- formatting

export function fmtBytes(n?: number | null): string {
  if (n == null || !isFinite(n)) return "–";
  const u = ["B", "KB", "MB", "GB", "TB"];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n < 10 && i ? n.toFixed(1) : Math.round(n)} ${u[i]}`;
}

export function fmtDuration(s?: number | null): string {
  if (s == null) return "–";
  if (s < 60) return `${Math.round(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

export function basename(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? p : p.slice(i + 1);
}

export function dirname(p: string): string {
  const i = p.lastIndexOf("/");
  return i < 0 ? "" : p.slice(0, i);
}

export function joinPath(a: string, b: string): string {
  return a ? `${a}/${b}` : b;
}
