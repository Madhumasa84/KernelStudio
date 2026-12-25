// Open files: buffers, saving with revision checks, external-change handling.
//
// The runtime refuses a write whose expected revision no longer matches the
// file on disk. When that happens (for example because a coding agent edited
// the file) the buffer is never written over the agent's change: the tab
// shows a conflict bar offering Compare, Reload, or an explicit Overwrite.

import { setDiagnostics } from "@codemirror/lint";
import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { createState } from "./editor";
import { assist, forget, textChanged } from "./lsp";
import { editsBetween, formattable, lintable, locate, merge, offsetOf, requestFormat, requestLint, setProblems, toDiagnostic, toProblem, type FileProblems, type Report } from "./problems";
import { RpcError, errorText } from "./transport";
import { basename, confirm, dirname, get, log, rpc, set, showError, toast, useStore, type Tab, type TabKind } from "./store";

export interface Buffer {
  root: string;
  path: string;
  state: EditorState;
  /** Revision of the file the buffer is based on (null = new file). */
  revision: string | null;
  saved: string;
  readOnly: boolean;
  saving?: boolean;
}

export const buffers = new Map<string, Buffer>();
const watched = new Map<string, number>();

/** The one editor view and the buffer it shows; the editor area sets both. */
export const editor: { view: EditorView | null; key: string | null } = { view: null, key: null };

/**
 * Change a buffer: through the view when that shows it, so the view follows.
 * After a buffer was replaced (reloaded, or opened again) the view has the old
 * text until React renders, and going through it would bring that text back.
 */
export function transact(key: string, spec: (state: EditorState) => TransactionSpec) {
  const b = buffers.get(key);
  if (!b) return;
  if (editor.key === key && editor.view?.state === b.state) return editor.view.dispatch(spec(b.state));
  const tr = b.state.update(spec(b.state));
  if (tr.docChanged) bufferChanged(key, tr.state);
  else b.state = tr.state;
}

export const keyOf = (root: string, path: string) => `${root}:${path}`;

const IMAGE = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"]);
const VIDEO = new Set(["mp4", "webm", "ogv", "mov", "m4v"]);
const TABLE = new Set(["csv", "tsv", "jsonl", "ndjson", "parquet", "pq"]);
export const MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", bmp: "image/bmp",
  ico: "image/x-icon", svg: "image/svg+xml", avif: "image/avif",
  mp4: "video/mp4", webm: "video/webm", ogv: "video/ogg", mov: "video/quicktime", m4v: "video/mp4",
};

export function extOf(path: string): string {
  const n = basename(path).toLowerCase();
  const i = n.lastIndexOf(".");
  return i < 0 ? "" : n.slice(i + 1);
}

export function viewerFor(path: string): TabKind {
  const e = extOf(path);
  if (IMAGE.has(e)) return "image";
  if (VIDEO.has(e)) return "video";
  // Data files open in the sampled table preview (safe for files of any
  // size); the preview's "Open as text" button opens text formats for editing.
  if (TABLE.has(e)) return "table";
  // A notebook opens rendered; its "Open as text" button opens the JSON.
  if (e === "ipynb") return "notebook";
  return "file";
}

export function isTabular(path: string) {
  return TABLE.has(extOf(path));
}

function addTab(tab: Tab) {
  set((s) => {
    const exists = s.tabs.some((t) => t.key === tab.key);
    return { tabs: exists ? s.tabs.map((t) => (t.key === tab.key ? { ...t, ...tab } : t)) : [...s.tabs, tab], activeTab: tab.key };
  });
}

export function updateTab(key: string, patch: Partial<Tab>) {
  set((s) => ({ tabs: s.tabs.map((t) => (t.key === key ? { ...t, ...patch } : t)) }));
}

function editorOpts(readOnly: boolean) {
  const st = get().settings;
  return { tabSize: st.tabSize, wordWrap: st.wordWrap, fontSize: st.editorFontSize, readOnly };
}

function isReadOnlyRoot(root: string): boolean {
  const r = get().info?.welcome?.roots?.find((x: any) => x.id === root);
  return r ? !r.writable : false;
}

/** Open a file in the most suitable viewer. */
export async function openFile(root: string, path: string, opts: { as?: TabKind; line?: number; col?: number } = {}) {
  let kind = opts.as ?? viewerFor(path);
  // A line number is a place in the file's text, not in the rendered notebook.
  if (kind === "notebook" && opts.line && !opts.as) kind = "file";
  if (kind === "table" || kind === "notebook") {
    addTab({ key: `${kind}:${keyOf(root, path)}`, kind, title: basename(path), root, path });
    return;
  }
  if (kind === "image" || kind === "video") {
    addTab({ key: `${kind}:${keyOf(root, path)}`, kind, title: basename(path), root, path });
    return;
  }
  const key = keyOf(root, path);
  if (buffers.has(key)) {
    const shown = get().activeTab === key && editor.key === key ? editor.view : null;
    set({ activeTab: key });
    if (!opts.line) return;
    // A tab that is already on screen does not render again: go there now.
    if (shown) jumpTo(shown, opts.line, opts.col);
    else pendingJump.set(key, { line: opts.line, col: opts.col ?? 1 });
    return;
  }
  try {
    const res = await rpc().request("fs.read", { root, path });
    if (res.r.binary) {
      addTab({ key, kind: "text", title: basename(path), root, path, data: { message: "This file looks binary and cannot be edited as text." } });
      return;
    }
    const text = new TextDecoder().decode(res.att ?? new Uint8Array());
    const readOnly = isReadOnlyRoot(root);
    buffers.set(key, { root, path, state: createState(text, path, editorOpts(readOnly)), revision: res.r.revision, saved: text, readOnly });
    if (opts.line) pendingJump.set(key, { line: opts.line, col: opts.col ?? 1 });
    addTab({ key, kind: "file", title: basename(path), root, path, readOnly, dirty: false, conflict: null });
    watchDir(root, dirname(path));
    void lintBuffer(key);
    void assist(key);
  } catch (e) {
    if (e instanceof RpcError && e.code === "too_large") {
      addTab({ key, kind: "text", title: basename(path), root, path, data: { message: `${e.message}. Open it from a terminal (e.g. less) instead.` } });
    } else showError(e, `Cannot open ${path}`);
  }
}

/** Where to put the cursor once the editor shows a tab (search results, problems). */
export const pendingJump = new Map<string, { line: number; col: number }>();

export function jumpTo(view: EditorView, line: number, col = 1) {
  const pos = offsetOf(view.state.doc, line, col);
  view.dispatch({ selection: EditorSelection.cursor(pos), effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  view.focus();
}

/** Create an empty buffer for a new, not yet existing file. */
export function newBuffer(root: string, path: string, text = "") {
  const key = keyOf(root, path);
  buffers.set(key, { root, path, state: createState(text, path, editorOpts(false)), revision: null, saved: "", readOnly: false });
  addTab({ key, kind: "file", title: basename(path), root, path, dirty: text !== "" });
}

export function bufferChanged(key: string, state: EditorState) {
  const b = buffers.get(key);
  if (!b) return;
  b.state = state;
  const dirty = state.doc.toString() !== b.saved;
  const tab = get().tabs.find((t) => t.key === key);
  if (tab && tab.dirty !== dirty) updateTab(key, { dirty });
  if (dirty) scheduleAutosave(key);
  textChanged(key);
}

const autosaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
function scheduleAutosave(key: string) {
  const s = get().settings;
  if (!s.autosave) return;
  clearTimeout(autosaveTimers.get(key));
  autosaveTimers.set(key, setTimeout(() => {
    const tab = get().tabs.find((t) => t.key === key);
    if (tab?.dirty && !tab.conflict) void save(key, { quiet: true });
  }, Math.max(300, s.autosaveDelay)));
}

/** Save a buffer. Never overwrites a file that changed on disk unless `force`. */
export async function save(key: string, opts: { force?: boolean; quiet?: boolean } = {}): Promise<boolean> {
  const b = buffers.get(key);
  if (!b || b.readOnly || b.saving) return false;
  b.saving = true;
  try {
    // Autosave (quiet) never formats: the text would move under the cursor.
    if (!opts.quiet && !opts.force && get().settings.formatOnSave && formattable(b.path)) await formatBuffer(key, { onSave: true });
    const text = b.state.doc.toString();
    const r = await rpc().call("fs.write", {
      root: b.root, path: b.path, content: text,
      ...(b.revision ? { expected_revision: b.revision } : {}),
      ...(opts.force ? { force: true } : {}),
    });
    b.revision = r.revision;
    b.saved = text;
    const still = b.state.doc.toString() === text;
    updateTab(key, { dirty: !still, conflict: null });
    if (!opts.quiet) toast(`Saved ${basename(b.path)}`, "success");
    void lintBuffer(key);
    void assist(key);
    return true;
  } catch (e) {
    if (e instanceof RpcError && e.code === "conflict") {
      updateTab(key, { conflict: e.message });
      log(`Save refused for ${b.path}: ${e.message}`, "error");
    } else showError(e, `Saving ${b.path} failed`);
    return false;
  } finally {
    b.saving = false;
  }
}

/** Replace the buffer with the file on disk (discarding unsaved edits). */
export async function reload(key: string) {
  const b = buffers.get(key);
  if (!b) return;
  const res = await rpc().request("fs.read", { root: b.root, path: b.path });
  const text = new TextDecoder().decode(res.att ?? new Uint8Array());
  b.state = createState(text, b.path, editorOpts(b.readOnly));
  b.revision = res.r.revision;
  b.saved = text;
  updateTab(key, { dirty: false, conflict: null, data: { reloaded: Date.now() } });
  showProblems(key);
  void lintBuffer(key);
  void assist(key);
}

// ---------------------------------------------------------------- lint and format

const lintRuns = new Map<string, number>();

/** The last word of each tool: the linter's on the saved text, the language server's on the text it was sent. */
const checks = new Map<string, { lint?: Report & { file: FileProblems }; server?: Report }>();

/** Check a file with the installed linter and show what it found. */
export async function lintBuffer(key: string) {
  const b = buffers.get(key);
  if (!b || b.revision == null || !lintable(b.path) || !get().settings.lint) return;
  const run = (lintRuns.get(key) ?? 0) + 1;
  lintRuns.set(key, run);
  const found = await requestLint(b.root, b.path);
  // Out of date: a later check is on its way, the tab was closed, lint was
  // turned off, or the file on disk is no longer the one this buffer shows.
  if (lintRuns.get(key) !== run || buffers.get(key) !== b || !get().settings.lint) return;
  if (found.revision && found.revision !== b.revision) return;
  const doc = b.state.toText(b.saved);
  checks.set(key, { ...checks.get(key), lint: { doc, found: locate(doc, found.items), truncated: found.truncated, file: found } });
  showProblems(key);
  if (found.note && !found.tool) log(`${b.path} was not checked: ${found.note}`);
}

/** Keep what the language server found in an open file; null when it no longer looks at it. */
export function serverProblems(key: string, server: Report | null) {
  if (!server && !checks.get(key)?.server) return;
  checks.set(key, { ...checks.get(key), server: server ?? undefined });
  showProblems(key);
}

function showProblems(key: string) {
  const b = buffers.get(key);
  if (!b) return;
  const { lint, server } = checks.get(key) ?? {};
  const doc = b.state.doc;
  const found = merge(doc, lint, server);
  const file: FileProblems = lint?.file ?? { root: b.root, path: b.path, tool: null, items: [] };
  const truncated = Boolean(lint?.truncated || server?.truncated);
  setProblems(key, lint || server ? { ...file, truncated, items: found.map((p) => toProblem(doc, p)) } : null);
  transact(key, (state) => setDiagnostics(state, found.map(toDiagnostic)));
}

// Turning lint off clears what it found; turning it on checks the open files.
useStore.subscribe((s, before) => {
  if (s.settings.lint === before.settings.lint) return;
  for (const key of buffers.keys()) {
    if (s.settings.lint) void lintBuffer(key);
    else if (checks.get(key)?.lint) {
      checks.set(key, { ...checks.get(key), lint: undefined });
      showProblems(key);
    }
  }
});

/**
 * Format a buffer with the installed formatter. The result is an edit of the
 * buffer, undone like any other; nothing is written to disk here.
 */
export async function formatBuffer(key: string, opts: { onSave?: boolean } = {}): Promise<boolean> {
  const b = buffers.get(key);
  if (!b || b.readOnly) return false;
  const text = b.state.doc.toString();
  try {
    const out = await requestFormat(b.root, b.path, text);
    if (out.text == null) {
      if (!opts.onSave) toast(`${basename(b.path)} is already formatted`);
      return true;
    }
    // Typed in the meantime: the answer is for a text that is gone.
    if (buffers.get(key) !== b || b.state.doc.toString() !== text) return false;
    const changes = editsBetween(text, out.text);
    transact(key, () => ({ changes, userEvent: "format" }));
    if (!opts.onSave) toast(`Formatted ${basename(b.path)} with ${out.tool}`, "success");
    return true;
  } catch (e) {
    // A save goes on unformatted: a syntax error must not keep work from disk.
    if (opts.onSave) log(`${b.path} was saved without formatting: ${errorText(e)}`, "error");
    else showError(e, `Formatting ${basename(b.path)} failed`);
    return false;
  }
}

/** Fetch the on-disk version for a side-by-side comparison with the buffer. */
export async function compareWithDisk(key: string) {
  const b = buffers.get(key);
  if (!b) return;
  try {
    const res = await rpc().request("fs.read", { root: b.root, path: b.path });
    const disk = new TextDecoder().decode(res.att ?? new Uint8Array());
    openDiff(`disk:${key}`, `${basename(b.path)} (disk ↔ yours)`, b.path, disk, b.state.doc.toString(), "On disk", "Your unsaved version");
  } catch (e) {
    showError(e, "Compare failed");
  }
}

export function openDiff(key: string, title: string, path: string, left: string, right: string, leftLabel: string, rightLabel: string) {
  addTab({ key: `diff:${key}`, kind: "diff", title, path, data: { left, right, leftLabel, rightLabel } });
}

export async function closeTab(key: string) {
  const tab = get().tabs.find((t) => t.key === key);
  if (tab?.dirty) {
    const ok = await confirm(`Close ${tab.title} without saving?`, "Your unsaved changes will be lost.", { confirmLabel: "Close without saving" });
    if (!ok) return;
  }
  forget(key);
  buffers.delete(key);
  lintRuns.delete(key);
  checks.delete(key);
  setProblems(key, null);
  clearTimeout(autosaveTimers.get(key));
  set((s) => {
    const i = s.tabs.findIndex((t) => t.key === key);
    const tabs = s.tabs.filter((t) => t.key !== key);
    const active = s.activeTab === key ? (tabs[Math.min(i, tabs.length - 1)]?.key ?? null) : s.activeTab;
    return { tabs, activeTab: active };
  });
}

// ---------------------------------------------------------------- changes on disk

export function watchDir(root: string, dir: string) {
  const k = keyOf(root, dir);
  const n = watched.get(k) ?? 0;
  watched.set(k, n + 1);
  if (n === 0) rpc().call("fs.watch", { root, path: dir }).catch(() => watched.delete(k));
}

export function unwatchDir(root: string, dir: string) {
  const k = keyOf(root, dir);
  const n = (watched.get(k) ?? 1) - 1;
  if (n <= 0) {
    watched.delete(k);
    rpc().call("fs.unwatch", { root, path: dir }).catch(() => {});
  } else watched.set(k, n);
}

/** Called for every fs.changed event: refresh clean buffers, flag dirty ones. */
export async function onFsChanged(changes: { root: string; path: string }[]) {
  const touched = new Set(changes.map((c) => keyOf(c.root, c.path)));
  for (const [key, b] of buffers) {
    if (!touched.has(key) && !touched.has(keyOf(b.root, dirname(b.path)))) continue;
    if (b.saving) continue;
    try {
      const st = await rpc().call("fs.stat", { root: b.root, path: b.path });
      const tab = get().tabs.find((t) => t.key === key);
      if (!st.exists) {
        if (b.revision) updateTab(key, { conflict: "The file was deleted or renamed on disk." });
        continue;
      }
      if (st.revision === b.revision) continue;
      if (tab?.dirty) {
        updateTab(key, { conflict: "The file changed on disk (for example by a coding agent) while you have unsaved edits." });
      } else {
        await reload(key);
        log(`Reloaded ${b.path}: changed on disk`);
      }
    } catch {
      /* ignore transient errors */
    }
  }
}

// ---------------------------------------------------------------- uploads & downloads

const CHUNK = 1 << 20;

export async function uploadFiles(root: string, dir: string, files: FileList | File[]) {
  for (const f of Array.from(files)) {
    const path = dir ? `${dir}/${f.name}` : f.name;
    let id: number | null = null;
    try {
      const begin = await rpc().call("fs.upload_begin", { root, path, size: f.size });
      id = begin.upload_id;
      const size = begin.chunk_size ?? CHUNK;
      for (let off = 0; off < f.size; off += size) {
        const bytes = new Uint8Array(await f.slice(off, off + size).arrayBuffer());
        await rpc().call("fs.upload_chunk", { upload_id: id, offset: off }, bytes);
      }
      await rpc().call("fs.upload_finish", { upload_id: id });
      toast(`Uploaded ${f.name}`, "success");
    } catch (e) {
      if (id != null) rpc().call("fs.upload_cancel", { upload_id: id }).catch(() => {});
      showError(e, `Upload of ${f.name} failed`);
    }
  }
}

/** Read a whole file in chunks (bounded by `limit`). */
export async function readAll(root: string, path: string, limit = 512 * 1024 * 1024): Promise<Uint8Array> {
  const st = await rpc().call("fs.stat", { root, path });
  if (st.size > limit) throw new Error(`file is larger than ${Math.round(limit / 1048576)} MB`);
  const out = new Uint8Array(st.size);
  let off = 0;
  while (off < st.size) {
    const r = await rpc().request("fs.read_chunk", { root, path, offset: off, length: 4 * 1024 * 1024 });
    const chunk = r.att ?? new Uint8Array();
    if (!chunk.length) break;
    out.set(chunk.subarray(0, Math.min(chunk.length, st.size - off)), off);
    off += chunk.length;
  }
  return out.subarray(0, off);
}

export async function download(root: string, path: string) {
  try {
    const data = await readAll(root, path);
    const url = URL.createObjectURL(new Blob([data as BlobPart], { type: "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = basename(path);
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  } catch (e) {
    showError(e, `Download of ${path} failed`);
  }
}
