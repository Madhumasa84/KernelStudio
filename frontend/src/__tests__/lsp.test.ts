import { completionStatus, currentCompletions, startCompletion } from "@codemirror/autocomplete";
import { forEachDiagnostic } from "@codemirror/lint";
import { LSPPlugin } from "@codemirror/lsp-client";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bufferChanged, buffers, closeTab, editor, keyOf, newBuffer, openFile, reload, save } from "../lib/files";
import { SYNC_DELAY_MS, goToDefinition, restartServers, wireLanguageServers } from "../lib/lsp";
import { DEFAULT_SETTINGS, get, set, setTransport } from "../lib/store";
import { RpcError } from "../lib/transport";

const enc = (s: string) => new TextEncoder().encode(s);
const key = (path: string) => keyOf("work", path);
const wait = (ms = 0) => vi.advanceTimersByTimeAsync(ms);

const CAPABILITIES = { textDocumentSync: 2, completionProvider: { triggerCharacters: ["."] }, hoverProvider: true, definitionProvider: true };

/** A runtime with files and a language server. `answers` may be replaced. */
function runtime(files: Record<string, string>, opts: { terminal?: boolean; exchange?: boolean } = {}) {
  const calls: [string, any][] = [];
  const handlers = new Map<string, (p: any) => unknown>();
  const answers: Record<string, (p: any) => any> = {
    "lsp.start": () => ({ server: "basedpyright", capabilities: CAPABILITIES }),
    "lsp.stop": () => ({}),
    "lsp.complete": () => ({ list: 7, isIncomplete: false, items: [{ label: "alpha", kind: 3 }, { label: "beta", kind: 6 }] }),
    "lsp.describe": () => ({ documentation: null }),
    "lsp.hover": () => ({ hover: null }),
    "lsp.definition": () => ({ targets: [] }),
    "code.lint": (p) => ({ tool: "ruff", problems: [], revision: `r:${files[p.path]}` }),
  };
  const reply = async (m: string, p: any) => {
    calls.push([m, p]);
    if (answers[m]) return { r: await answers[m](p) };
    if (m === "fs.read") return { r: { revision: `r:${files[p.path]}`, binary: false }, att: enc(files[p.path]) };
    if (m === "fs.write") {
      files[p.path] = p.content;
      return { r: { revision: `r:${p.content}` } };
    }
    return { r: {} };
  };
  setTransport({
    usesExchange: Boolean(opts.exchange),
    request: reply,
    call: async (m: string, p: any) => (await reply(m, p)).r,
    note: (m: string, p: any) => void calls.push([m, p]),
    on: (m: string, h: any) => (handlers.set(m, h), () => {}),
  } as any);
  set({
    info: { welcome: { features: { terminal: { enabled: opts.terminal ?? true, reason: "no" } }, roots: [{ id: "work", label: "Work", path: "/w", writable: true }] } } as any,
    tabs: [], activeTab: null, problems: {}, output: [], toasts: [], settings: { ...DEFAULT_SETTINGS, autosave: false },
  });
  wireLanguageServers();
  handlers.get("session.welcome")!({});
  const of = (...methods: string[]) => calls.filter(([m]) => methods.includes(m));
  return { files, calls, answers, of, emit: async (m: string, p: any) => { await handlers.get(m)!(p); await wait(); } };
}

/** Show a buffer in the one editor view, as the editor area does. */
function show(path: string): EditorView {
  if (!editor.view) {
    const view: EditorView = new EditorView({
      parent: document.body,
      dispatch: (tr) => {
        view.update([tr]);
        const b = buffers.get(editor.key ?? "");
        if (tr.docChanged) bufferChanged(editor.key!, view.state);
        else if (b) b.state = view.state;
      },
    });
    editor.view = view;
  }
  editor.key = key(path);
  editor.view.setState(buffers.get(key(path))!.state);
  return editor.view;
}

const underlines = (path: string) => {
  const out: string[] = [];
  forEachDiagnostic(buffers.get(key(path))!.state, (d, from, to) => out.push(`${from}-${to} ${d.source} ${d.message}`));
  return out;
};
const problem = (line: number, from: number, to: number, p: any = {}) => ({
  range: { start: { line, character: from }, end: { line, character: to } }, severity: 1, code: "reportCallIssue", source: "basedpyright", message: "wrong", ...p,
});

beforeEach(() => {
  vi.useFakeTimers();
  // jsdom measures nothing; the editor asks for it when it scrolls.
  Range.prototype.getClientRects ??= () => [] as any;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
afterEach(async () => {
  editor.view?.destroy();
  editor.view = editor.key = null;
  set((s) => ({ tabs: s.tabs.map((x) => ({ ...x, dirty: false })) }));
  for (const k of [...buffers.keys()]) await closeTab(k);
  await wait(1000);
  setTransport(null);
  vi.useRealTimers();
});

describe("a language server's files", () => {
  it("starts one server for a workspace, at its first Python file", async () => {
    const rt = runtime({ "a.md": "# a\n", "a.py": "x = 1\n", "b.pyi": "y: int\n" });
    await openFile("work", "a.md");
    await wait();
    expect(rt.of("lsp.start")).toEqual([]);
    await Promise.all([openFile("work", "a.py"), openFile("work", "b.pyi")]);
    await wait();
    expect(rt.of("lsp.start")).toEqual([["lsp.start", { root: "work" }]]);
    expect(rt.of("lsp.open").map(([, p]) => p).sort((a, b) => (a.path < b.path ? -1 : 1))).toEqual([
      { root: "work", path: "a.py", version: 1, text: "x = 1\n" }, { root: "work", path: "b.pyi", version: 1, text: "y: int\n" },
    ]);
  });

  it("sends typing once it rests, as the change it was", async () => {
    const rt = runtime({ "a.py": `${"# long\n".repeat(300)}x = 1\n`, "b.py": "y = 2\n" });
    await openFile("work", "a.py");
    await openFile("work", "b.py");
    await wait();
    const view = show("a.py");
    const end = view.state.doc.length;
    for (const [i, ch] of [..."y = 2"].entries()) {
      view.dispatch({ changes: { from: end + i, insert: ch } });
      await wait(100);
    }
    expect(rt.of("lsp.change")).toEqual([]);
    await wait(SYNC_DELAY_MS);
    const at = { line: 301, character: 0 };
    expect(rt.of("lsp.change")).toEqual([["lsp.change", { root: "work", path: "a.py", version: 2, changes: [{ range: { start: at, end: at }, text: "y = 2" }] }]]);
    // At rest there is nothing to say.
    const before = rt.calls.length;
    await wait(60_000);
    expect(rt.calls.length).toBe(before);
  });

  it("keeps a file open while another is shown, and closes it with its tab", async () => {
    const rt = runtime({ "a.py": "x = 1\n", "b.py": "y = 2\n" });
    await openFile("work", "a.py");
    await openFile("work", "b.py");
    await wait();
    show("a.py");
    show("b.py");
    show("a.py");
    await wait(1000);
    expect(rt.of("lsp.open").length).toBe(2);
    expect(rt.of("lsp.close")).toEqual([]);
    await closeTab(key("b.py"));
    await wait();
    expect(rt.of("lsp.close")).toEqual([["lsp.close", { root: "work", path: "b.py" }]]);
    // The last one: the runtime may have stopped the server by the next.
    await closeTab(key("a.py"));
    await wait();
    await openFile("work", "a.py");
    await wait();
    expect(rt.of("lsp.start").length).toBe(2);
    expect(rt.of("lsp.open").length).toBe(3);
  });

  // The editor area shows a replaced buffer a moment later, when React renders.
  it.each([
    ["reloaded from disk", () => reload(key("a.py"))],
    ["closed and opened again", async () => { await closeTab(key("a.py")); await openFile("work", "a.py"); }],
  ])("keeps the text on disk when a file on screen is %s", async (_, again) => {
    const rt = runtime({ "a.py": "x = 1\n" });
    await openFile("work", "a.py");
    await wait(1000);
    const view = show("a.py");
    view.dispatch({ changes: { from: 0, insert: "# mine\n" } });
    await save(key("a.py"));
    await wait(1000);
    rt.files["a.py"] = "x = 2 # theirs\n";
    await again();
    const text = () => buffers.get(key("a.py"))!.state.doc.toString();
    expect(text()).toBe("x = 2 # theirs\n");
    await wait(1000);
    expect(text()).toBe("x = 2 # theirs\n");
    expect(show("a.py").state.doc.toString()).toBe("x = 2 # theirs\n");
    expect(LSPPlugin.get(view)).not.toBeNull();
  });

  it("asks for a server again after its only file was closed while it started", async () => {
    const rt = runtime({ "a.py": "x = 1\n", "b.py": "y = 2\n" });
    const start = rt.answers["lsp.start"];
    rt.answers["lsp.start"] = (p) => new Promise((r) => setTimeout(() => r(start(p)), 2000));
    await openFile("work", "a.py");
    await wait(100);
    await closeTab(key("a.py"));
    await wait(5000);
    expect(rt.of("lsp.open")).toEqual([]);
    // By now the runtime may have stopped the server that nobody used.
    await openFile("work", "b.py");
    await wait(5000);
    expect(rt.of("lsp.start").length).toBe(2);
    expect(rt.of("lsp.open").map(([, p]) => p.path)).toEqual(["b.py"]);
  });

  it("adds a new file when it is saved, and sends a reloaded one again as a change", async () => {
    const rt = runtime({});
    newBuffer("work", "new.py", "x = 1\n");
    await wait(1000);
    expect(rt.of("lsp.start", "lsp.open")).toEqual([]);
    await save(key("new.py"));
    await wait(1000);
    expect(rt.of("lsp.open").map(([, p]) => p.text)).toEqual(["x = 1\n"]);
    rt.files["new.py"] = "z = 3\n";
    await reload(key("new.py"));
    await wait(1000);
    expect(rt.of("lsp.open").length).toBe(1);
    expect(rt.of("lsp.change").map(([, p]) => p.version)).toEqual([2]);
    expect(LSPPlugin.get(show("new.py"))).not.toBeNull();
  });

  it("leaves a very long file alone", async () => {
    const rt = runtime({ "big.py": "x = 1\n".repeat(60_000) });
    await openFile("work", "big.py");
    await wait(1000);
    expect(rt.of("lsp.start", "lsp.open")).toEqual([]);
    expect(LSPPlugin.get(show("big.py"))).toBeNull();
  });

  it("lets go of a file that grows very long", async () => {
    const rt = runtime({ "a.py": "x = 1\n" });
    await openFile("work", "a.py");
    await wait();
    const view = show("a.py");
    view.dispatch({ changes: { from: 0, insert: "# long line\n".repeat(30_000) } });
    await wait(SYNC_DELAY_MS);
    expect(rt.of("lsp.change")).toEqual([]);
    expect(rt.of("lsp.close")).toEqual([["lsp.close", { root: "work", path: "a.py" }]]);
    expect(LSPPlugin.get(view)).toBeNull();
  });
});

describe("when there is no server", () => {
  it("starts none where the terminal is disabled or the setting is off", async () => {
    let rt = runtime({ "a.py": "x = 1\n" }, { terminal: false });
    await openFile("work", "a.py");
    await wait(1000);
    expect(rt.calls.filter(([m]) => m.startsWith("lsp."))).toEqual([]);
    await closeTab(key("a.py"));

    rt = runtime({ "a.py": "x = 1\n" });
    set((s) => ({ settings: { ...s.settings, languageServer: false } }));
    await openFile("work", "a.py");
    await wait(1000);
    expect(rt.of("lsp.start", "lsp.open")).toEqual([]);
  });

  it("says once what to install", async () => {
    const rt = runtime({ "a.py": "x = 1\n", "b.py": "y = 2\n" });
    rt.answers["lsp.start"] = () => ({ server: null, hint: "Run pip install basedpyright" });
    await openFile("work", "a.py");
    await wait();
    expect(get().toasts.map((t) => t.text)).toEqual(["Run pip install basedpyright"]);
    await openFile("work", "b.py");
    await wait();
    // Asked once for the workspace, and not said again in another session.
    expect(rt.of("lsp.start").length).toBe(1);
    await closeTab(key("a.py"));
    await closeTab(key("b.py"));
    await rt.emit("session.welcome", {});
    await openFile("work", "a.py");
    await wait();
    expect(rt.of("lsp.start").length).toBe(2);
    expect(get().toasts.length).toBe(1);
    // Asked for by hand, the answer is given again.
    await restartServers();
    await wait();
    expect(get().toasts.length).toBe(2);
  });

  it("says when a server does not start, and goes on without", async () => {
    const rt = runtime({ "a.py": "x = 1\n" });
    rt.answers["lsp.start"] = () => { throw new RpcError({ code: "command_failed", message: "pylsp did not start: no module named pylsp" }); };
    await openFile("work", "a.py");
    await wait();
    expect(get().toasts.map((t) => t.text).join()).toContain("no module named pylsp");
    expect(get().tabs.length).toBe(1);
    expect(rt.of("lsp.open")).toEqual([]);
  });

  it("follows the setting: off stops the server and clears what it found, on starts it", async () => {
    const rt = runtime({ "a.py": "f(1)\n" });
    await openFile("work", "a.py");
    await wait();
    await rt.emit("lsp.problems", { root: "work", path: "a.py", version: 1, server: "basedpyright", problems: [problem(0, 0, 1)], truncated: false });
    expect(underlines("a.py").length).toBe(1);
    set((s) => ({ settings: { ...s.settings, languageServer: false } }));
    await wait();
    expect(rt.of("lsp.stop").length).toBe(1);
    expect(underlines("a.py")).toEqual([]);
    expect(LSPPlugin.get(show("a.py"))).toBeNull();
    set((s) => ({ settings: { ...s.settings, languageServer: true } }));
    await wait();
    expect(rt.of("lsp.start").length).toBe(2);
    expect(LSPPlugin.get(editor.view!)).not.toBeNull();
  });

  it("reports a crash and does not start the server again by itself", async () => {
    const rt = runtime({ "a.py": "x = 1\n", "b.py": "y = 1\n" });
    await openFile("work", "a.py");
    await wait();
    await rt.emit("lsp.exited", { root: "work", server: "basedpyright", message: "It crashed." });
    expect(get().toasts.at(-1)).toMatchObject({ level: "error", text: expect.stringContaining("basedpyright has stopped: It crashed.") });
    await openFile("work", "b.py");
    show("b.py").dispatch({ changes: { from: 0, insert: "# " } });
    await wait(1000);
    expect(rt.of("lsp.start").length).toBe(1);
    await restartServers();
    await wait();
    expect(rt.of("lsp.start").length).toBe(2);
    expect(rt.of("lsp.open").slice(1).map(([, p]) => p.path).sort()).toEqual(["a.py", "b.py"]);
  });

  it("opens the files again for a runtime that was restarted", async () => {
    const rt = runtime({ "a.py": "x = 1\n" });
    await openFile("work", "a.py");
    await wait();
    await rt.emit("session.welcome", {});
    expect(rt.of("lsp.start").length).toBe(2);
    expect(rt.of("lsp.open").length).toBe(2);
  });
});

describe("problems from the server", () => {
  it("stand beside the linter's, each once and with its source", async () => {
    const rt = runtime({ "a.py": "import os\nprint(nme, 1 + 'a')\n" });
    rt.answers["code.lint"] = () => ({ tool: "ruff", problems: [
      { line: 1, col: 8, end_line: 1, end_col: 10, severity: "warning", code: "F401", message: "`os` imported but unused" },
      { line: 2, col: 7, end_line: 2, end_col: 10, severity: "error", code: "F821", message: "Undefined name `nme`" },
    ] });
    await openFile("work", "a.py");
    await wait();
    await rt.emit("lsp.problems", { root: "work", path: "a.py", version: 1, server: "basedpyright", truncated: false, problems: [
      problem(1, 12, 19, { code: "reportOperatorIssue", message: "Operator + not supported" }),
      problem(1, 6, 9, { code: "reportUndefinedVariable", message: '"nme" is not defined' }),
    ] });
    expect(get().problems[key("a.py")].items.map((p) => `${p.source} ${p.code} ${p.line}:${p.col}`)).toEqual(["ruff F401 1:8", "ruff F821 2:7", "basedpyright reportOperatorIssue 2:13"]);
    expect(underlines("a.py").length).toBe(3);

    // A later answer of the linter keeps the server's.
    rt.answers["code.lint"] = () => ({ tool: "ruff", problems: [] });
    show("a.py");
    await save(key("a.py"));
    await wait();
    expect(get().problems[key("a.py")].items.map((p) => p.code)).toEqual(["reportUndefinedVariable", "reportOperatorIssue"]);
  });

  it("are dropped when they are about an earlier text", async () => {
    const rt = runtime({ "a.py": "x = 1\n" });
    await openFile("work", "a.py");
    await wait();
    show("a.py").dispatch({ changes: { from: 0, insert: "y = 2\n" } });
    await wait(SYNC_DELAY_MS);
    await rt.emit("lsp.problems", { root: "work", path: "a.py", version: 1, server: "s", problems: [problem(0, 0, 1)], truncated: false });
    expect(underlines("a.py")).toEqual([]);
    await rt.emit("lsp.problems", { root: "work", path: "a.py", version: 2, server: "s", problems: [problem(1, 0, 1), problem(99, 5, 9)], truncated: false });
    expect(underlines("a.py").map((u) => u.split(" ")[0])).toEqual(["6-7", "12-12"]);
    await rt.emit("lsp.problems", { root: "work", path: "other.py", version: 1, server: "s", problems: [problem(0, 0, 1)], truncated: false });
    expect(Object.keys(get().problems)).toEqual([key("a.py")]);
  });
});

describe("in the editor", () => {
  const complete = async (view: EditorView, at: number) => {
    view.focus();
    view.dispatch({ selection: { anchor: at } });
    startCompletion(view);
    await wait(200);
  };

  it("completes from the server and asks for documentation when it is shown", async () => {
    const rt = runtime({ "a.py": "import m\nm.\n" });
    rt.answers["lsp.describe"] = () => ({ documentation: { kind: "markdown", value: 'Adds **two**.<img src=x onerror="alert(1)"><script>alert(2)</script>' } });
    await openFile("work", "a.py");
    await wait();
    const view = show("a.py");
    await complete(view, 11);
    expect(rt.of("lsp.complete")).toEqual([["lsp.complete", { root: "work", path: "a.py", position: { line: 1, character: 2 }, trigger: undefined }]]);
    const [first, second] = currentCompletions(view.state);
    expect([first.label, second.label]).toEqual(["alpha", "beta"]);
    const dom = (await (second.info as any)(second)) as HTMLElement;
    expect(rt.of("lsp.describe").at(-1)).toEqual(["lsp.describe", { root: "work", list: 7, index: 1 }]);
    expect(dom.querySelector("strong")!.textContent).toBe("two");
    expect(dom.querySelector("script, img")).toBeNull();
    expect(dom.innerHTML).not.toContain("onerror");
  });

  it.each([["while typing", false], ["only when asked for over a link that takes half a second", true]])("offers completions %s", async (_, exchange) => {
    const rt = runtime({ "a.py": "al\n" }, { exchange });
    await openFile("work", "a.py");
    await wait();
    const view = show("a.py");
    view.focus();
    view.dispatch({ changes: { from: 2, insert: "p" }, selection: { anchor: 3 }, userEvent: "input.type" });
    await wait(1000);
    expect(rt.of("lsp.complete").length).toBe(exchange ? 0 : 1);
    await complete(view, 3);
    expect(currentCompletions(view.state).map((c) => c.label)).toEqual(["alpha"]);
  });

  it("is quiet about a question without an answer", async () => {
    const rt = runtime({ "a.py": "x = m\n" });
    rt.answers["lsp.complete"] = () => { throw new RpcError({ code: "timeout", message: "basedpyright did not answer in 30 s" }); };
    await openFile("work", "a.py");
    await wait();
    const view = show("a.py");
    await complete(view, 5);
    expect(completionStatus(view.state)).toBeNull();
    expect(get().output.at(-1)!.text).toContain("did not answer");
    const said = get().output.length;
    rt.answers["lsp.complete"] = () => { throw new RpcError({ code: "cancelled", message: "a newer request took its place" }); };
    await complete(view, 5);
    expect(get().output.length).toBe(said);
    expect(get().toasts).toEqual([]);
  });

  it("goes to a definition in another file, counting in that file's text", async () => {
    const rt = runtime({ "a.py": "from b import f\nf()\n", "b.py": 's = "😀"; f = 1\n' });
    rt.answers["lsp.definition"] = () => ({ targets: [{ outside: "/usr/lib/typing.py", position: { line: 1, character: 1 } }, { root: "work", path: "b.py", position: { line: 0, character: 10 } }] });
    await openFile("work", "a.py");
    await wait();
    await goToDefinition(show("a.py"), 16);
    await wait();
    expect(rt.of("lsp.definition")).toEqual([["lsp.definition", { root: "work", path: "a.py", position: { line: 1, character: 0 } }]]);
    expect(get().activeTab).toBe(key("b.py"));
    const { pendingJump } = await import("../lib/files");
    expect(pendingJump.get(key("b.py"))).toEqual({ line: 1, col: 10 });
    pendingJump.clear();
  });

  it("names a definition outside the workspace and opens nothing", async () => {
    const rt = runtime({ "a.py": "import typing\n" });
    await openFile("work", "a.py");
    await wait();
    const view = show("a.py");
    rt.answers["lsp.definition"] = () => ({ targets: [{ outside: "/usr/lib/python3/typing.py", position: { line: 0, character: 0 } }] });
    await goToDefinition(view, 8);
    expect(get().toasts.at(-1)!.text).toBe("Defined outside the workspace: /usr/lib/python3/typing.py");
    rt.answers["lsp.definition"] = () => ({ targets: [] });
    await goToDefinition(view, 8);
    expect(get().toasts.at(-1)!.text).toBe("No definition was found.");
    expect(get().tabs.length).toBe(1);
    expect(rt.of("fs.read").length).toBe(1);
  });
});
