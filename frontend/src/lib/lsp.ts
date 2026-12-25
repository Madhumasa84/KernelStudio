// Python language servers in the editor: completion, problems, hover, go to
// definition.
//
// The runtime starts the server and speaks its protocol
// (crates/ks-runtime/src/lsp.rs). `@codemirror/lsp-client` is the editor's
// half: it asks in JSON-RPC, and `Link` turns that into the runtime's
// requests, in which files are (root, path). What a server says about code,
// such as a documentation string, comes from the project and its packages and
// is shown as untrusted content.
//
// A file is open for the server while its tab is open, whether or not the one
// editor view shows it.

import { autocompletion, type CompletionSource } from "@codemirror/autocomplete";
import { LSPClient, LSPPlugin, Workspace, hoverTooltips, serverCompletionSource, type Transport, type WorkspaceFile } from "@codemirror/lsp-client";
import type { Extension, Text } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { compartments, localCompletion } from "./editor";
import { buffers, editor, keyOf, openFile, serverProblems, transact } from "./files";
import { safeHtml } from "./html";
import { changesBetween, lintable, placeOf, type Found } from "./problems";
import { feature, get, log, rpc, showError, toast, updateSettings, usesExchangeTransport, useStore } from "./store";
import { RpcError, errorText } from "./transport";

/** How long typing rests before the server gets the new text. */
export const SYNC_DELAY_MS = 300;
/** A longer text might not fit in one message, and takes a server too long. */
const MAX_TEXT = 300_000;
/** The runtime gives a server 60 seconds to start, and 30 to answer. */
const START_TIMEOUT_MS = 70_000;
const ANSWER_TIMEOUT_MS = 35_000;

interface Position {
  line: number;
  character: number;
}

/** Offset of a server's position, kept inside the document. */
function offsetAt(doc: Text, { line, character }: Position): number {
  const l = doc.line(Math.min(Math.max(line, 0) + 1, doc.lines));
  return Math.min(l.from + Math.max(character, 0), l.to);
}

// ---------------------------------------------------------------- the client's two ends

/** Carries the client's messages to the runtime. A file's "URI" is its path. */
class Link implements Transport {
  /** The last completion list, to ask for the documentation of its items. */
  list = 0;
  private receive: ((message: string) => void) | null = null;

  constructor(readonly root: string, private readonly capabilities: unknown) {}

  subscribe(handler: (message: string) => void) {
    this.receive = handler;
  }

  unsubscribe() {
    this.receive = null;
  }

  send(message: string) {
    const { id, method, params } = JSON.parse(message);
    const file = params?.textDocument;
    const at = { root: this.root, path: file?.uri };
    if (method === "textDocument/didOpen") rpc().note("lsp.open", { ...at, version: file.version, text: file.text });
    else if (method === "textDocument/didChange") rpc().note("lsp.change", { ...at, version: file.version, changes: params.contentChanges });
    else if (method === "textDocument/didClose") rpc().note("lsp.close", at);
    else if (id != null) void this.ask(method, { ...at, position: params?.position }, params).then((result) => this.receive?.(JSON.stringify({ jsonrpc: "2.0", id, result })));
  }

  /** An editor asks all the time: a question without an answer is no answer, not a dialog. */
  private async ask(method: string, at: object, params: any): Promise<unknown> {
    try {
      switch (method) {
        case "initialize": return { capabilities: this.capabilities };
        case "textDocument/completion": {
          const r = await rpc().call("lsp.complete", { ...at, trigger: params.context?.triggerCharacter }, undefined, ANSWER_TIMEOUT_MS);
          this.list = r.list;
          return r;
        }
        case "textDocument/hover": return (await rpc().call("lsp.hover", at, undefined, ANSWER_TIMEOUT_MS)).hover;
        case "textDocument/definition": return (await rpc().call("lsp.definition", at, undefined, ANSWER_TIMEOUT_MS)).targets;
      }
    } catch (e) {
      // Overtaken by a later question, or the server has just stopped.
      if (!(e instanceof RpcError && ["cancelled", "not_found"].includes(e.code))) log(`${method}: ${errorText(e)}`, "error");
    }
    return null;
  }
}

interface OpenFile extends WorkspaceFile {
  extension: Extension;
}

class OpenFiles extends Workspace {
  files: OpenFile[] = [];
  root = "";

  syncFiles() {
    const updates = [];
    for (const file of this.files) {
      const now = buffers.get(keyOf(this.root, file.uri))?.state.doc;
      if (!now || now.eq(file.doc)) continue;
      const prevDoc = file.doc;
      file.doc = now;
      file.version++;
      updates.push({ file, prevDoc, changes: changesBetween(prevDoc, now) });
    }
    // The plugin collects the view's changes until told that they were sent.
    if (editor.view) LSPPlugin.get(editor.view)?.clear();
    return updates;
  }

  // Follows tabs (assist, forget), not the view, which shows one file at a time.
  openFile() {}
  closeFile() {}
}

// ---------------------------------------------------------------- one server for each root

interface Session {
  link: Link;
  client: LSPClient;
  files: OpenFiles;
}

/** By workspace root, while a Python file of it is open. Null: there is no server, and asking again would not help. */
const sessions = new Map<string, Promise<Session | null>>();

async function start(root: string): Promise<Session | null> {
  try {
    const r = await rpc().call("lsp.start", { root }, undefined, START_TIMEOUT_MS);
    if (!r.server) {
      log(r.hint);
      if (!get().settings.languageServerHint) {
        toast(r.hint);
        updateSettings({ languageServerHint: true });
      }
      return null;
    }
    const link = new Link(root, r.capabilities);
    const client = new LSPClient({ timeout: ANSWER_TIMEOUT_MS, sanitizeHTML: safeHtml, workspace: (c) => new OpenFiles(c) });
    const files = client.workspace as OpenFiles;
    files.root = root;
    client.connect(link);
    log(`Python files are checked by ${r.server}.`);
    return { link, client, files };
  } catch (e) {
    showError(e, "The Python language server did not start");
    return null;
  }
}

const enabled = () => get().settings.languageServer && feature("terminal").enabled;

/**
 * Give an open Python file the help of its workspace's language server, and
 * start that when it is the first. Called whenever the buffer was read or
 * written: a new file has a place in the project once it is saved.
 */
export async function assist(key: string): Promise<void> {
  const b = buffers.get(key);
  if (!b || b.revision == null || !lintable(b.path) || !enabled()) return;
  if (b.state.doc.length > MAX_TEXT) return leave(key);
  let starting = sessions.get(b.root);
  if (!starting) sessions.set(b.root, (starting = start(b.root)));
  const s = await starting;
  if (buffers.get(key) !== b) return;
  // Another server since (restarted, or its last file was closed): ask that one.
  if (sessions.get(b.root) !== starting) return assist(key);
  if (!s) return;
  let file = s.files.files.find((f) => f.uri === b.path);
  if (!file) {
    file = {
      uri: b.path, languageId: "python", version: 1, doc: b.state.doc, extension: extension(s, b.path),
      getView: () => (editor.key === key ? editor.view : null),
    };
    s.files.files.push(file);
    s.client.didOpen(file);
  } else textChanged(key);
  const { extension: ext } = file;
  if (compartments.assist.get(b.state) !== ext) transact(key, () => ({ effects: compartments.assist.reconfigure(ext) }));
}

/** The file's tab closes. The runtime stops a server that has had no file for a while. */
export function forget(key: string) {
  const b = buffers.get(key);
  const starting = b && sessions.get(b.root);
  if (!starting) return;
  void starting.then((s) => {
    if (!s) return;
    if (s.files.getFile(b.path)) {
      s.files.files = s.files.files.filter((f) => f.uri !== b.path);
      s.client.didClose(b.path);
    }
    // Also when it was closed before the server was ready to open it.
    if (!s.files.files.length && sessions.get(b.root) === starting) sessions.delete(b.root);
  });
}

/** Back to an editor without a server. */
function leave(key: string) {
  forget(key);
  const b = buffers.get(key);
  if (b && compartments.assist.get(b.state) !== localCompletion) transact(key, () => ({ effects: compartments.assist.reconfigure(localCompletion) }));
  serverProblems(key, null);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();

/** The text of a buffer changed: tell the server when typing rests. */
export function textChanged(key: string) {
  const b = buffers.get(key);
  if (!b || !lintable(b.path) || !sessions.has(b.root)) return;
  clearTimeout(timers.get(key));
  timers.set(key, setTimeout(async () => {
    timers.delete(key);
    const s = await sessions.get(b.root);
    if (b.state.doc.length > MAX_TEXT) leave(key);
    else s?.client.sync();
  }, SYNC_DELAY_MS));
}

/** Connect every open Python file again, to new servers or to those that run. */
function reconnect() {
  sessions.clear();
  for (const key of buffers.keys()) void assist(key);
}

/** Stop the servers, and let go of them. */
async function stop() {
  sessions.clear();
  for (const key of buffers.keys()) leave(key);
  await rpc().call("lsp.stop");
}

export async function restartServers() {
  if (!enabled()) return toast(get().settings.languageServer ? "Language servers are not available in this environment." : "The language server is turned off in Settings.");
  try {
    await stop();
  } catch (e) {
    return showError(e, "Restarting the language server failed");
  }
  updateSettings({ languageServerHint: false }); // asked for: say again what is missing
  reconnect();
}

useStore.subscribe((s, before) => {
  if (s.settings.languageServer === before.settings.languageServer) return;
  if (s.settings.languageServer) reconnect();
  else stop().catch(() => {});
});

/** Listen to the runtime this page is connected to. */
export function wireLanguageServers() {
  // A runtime that was restarted has no server, and one that this page comes
  // back to has the files of another page open.
  rpc().on("session.welcome", (info) => {
    if (info.alive !== false) reconnect();
  });
  rpc().on("lsp.problems", async (p) => {
    const s = await sessions.get(p.root);
    const file = s?.files.files.find((f) => f.uri === p.path);
    // About a text that has changed since: the next report is on its way.
    if (!file || (p.version != null && p.version !== file.version)) return;
    const found = p.problems.map((d: any): Found => {
      const from = offsetAt(file.doc, d.range.start);
      return {
        from, to: Math.max(from, offsetAt(file.doc, d.range.end)), severity: d.severity === 1 ? "error" : "warning",
        code: d.code ?? null, message: String(d.message), source: d.source || p.server,
      };
    });
    serverProblems(keyOf(p.root, p.path), { doc: file.doc, found, truncated: p.truncated });
  });
  rpc().on("lsp.exited", (p) => {
    sessions.set(p.root, Promise.resolve(null));
    for (const [key, b] of buffers) if (b.root === p.root) leave(key);
    toast(`${p.server} has stopped: ${p.message} Use “Restart the Python language server” in the command palette to start it again.`, "error");
  });
}

// ---------------------------------------------------------------- in the editor

/** The server's completions; the documentation of one is asked for when it is selected. */
function completions({ link }: Session): CompletionSource {
  return async (context) => {
    const result = await serverCompletionSource(context);
    const { list, root } = link;
    const plugin = context.view && LSPPlugin.get(context.view);
    if (!result || !plugin) return null;
    const info = (index: number) => async () => {
      const r = await rpc().call("lsp.describe", { root, list, index }).catch(() => null);
      if (!r?.documentation) return null;
      const dom = document.createElement("div");
      dom.className = "cm-lsp-documentation";
      dom.innerHTML = plugin.docToHTML(r.documentation); // through safeHtml
      return dom;
    };
    return { ...result, options: result.options.map((o, i) => ({ ...o, info: info(i) })) };
  };
}

function extension(s: Session, path: string): Extension {
  return [
    // Suggestions that come half a second late are in the way of typing.
    autocompletion({ activateOnTyping: !usesExchangeTransport(), override: [completions(s)] }),
    s.client.plugin(path, "python"),
    hoverTooltips({ hoverTime: 500 }),
    keymap.of([{ key: "F12", preventDefault: true, run: (view) => { void goToDefinition(view, view.state.selection.main.head); return true; } }]),
    EditorView.domEventHandlers({
      mousedown(e, view) {
        const mac = /Mac/.test(navigator.platform);
        if (e.button !== 0 || !(mac ? e.metaKey : e.ctrlKey) || e.shiftKey || e.altKey) return false;
        const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
        // Next to a word it is what it is in every editor: another cursor.
        if (pos == null || !view.state.wordAt(pos)) return false;
        void goToDefinition(view, pos);
        return true;
      },
    }),
  ];
}

export async function goToDefinition(view: EditorView, pos: number) {
  const plugin = LSPPlugin.get(view);
  if (!plugin) return toast("Go to definition needs a Python file and a language server.");
  plugin.client.sync();
  const targets: any[] | null = await plugin.client.request("textDocument/definition", { textDocument: { uri: plugin.uri }, position: plugin.toPosition(pos) });
  const inside = targets?.find((t) => t.root);
  if (!inside) return toast(targets?.length ? `Defined outside the workspace: ${targets[0].outside}` : "No definition was found.");
  // Opened first: the place is counted in the text of that file.
  await openFile(inside.root, inside.path, { as: "file" });
  const doc = buffers.get(keyOf(inside.root, inside.path))?.state.doc;
  if (doc) await openFile(inside.root, inside.path, { as: "file", ...placeOf(doc, offsetAt(doc, inside.position)) });
}
