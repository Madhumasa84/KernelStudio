import { diagnosticCount, forEachDiagnostic } from "@codemirror/lint";
import { EditorSelection, EditorState, Text } from "@codemirror/state";
import { afterEach, describe, expect, it } from "vitest";
import { buffers, closeTab, formatBuffer, keyOf, lintBuffer, openFile, save } from "../lib/files";
import { editsBetween, formattable, lintable, locate, merge, offsetOf, placeOf, problemCounts, toDiagnostic, type Found } from "../lib/problems";
import { DEFAULT_SETTINGS, get, set, setTransport } from "../lib/store";
import { RpcError } from "../lib/transport";

const INFO = { welcome: { roots: [{ id: "work", label: "Work", path: "/w", writable: true }] } };
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b?: Uint8Array) => new TextDecoder().decode(b ?? new Uint8Array());
const settle = () => new Promise((r) => setTimeout(r, 0));

interface Runtime {
  files: Record<string, string>;
  calls: [string, any][];
  /** What the linter and the formatter answer; replace to change it. */
  lint: (path: string, text: string) => any;
  format: (path: string, text: string) => string;
}

/** A runtime with files, a linter and a formatter. A file's revision is its text. */
function runtime(files: Record<string, string>): Runtime {
  const rt: Runtime = {
    files, calls: [],
    lint: (_path, text) => ({ tool: "ruff", problems: text.includes("import os") && !text.includes("os.name") ? [{ line: 1, col: 8, end_line: 1, end_col: 10, severity: "warning", code: "F401", message: "`os` imported but unused" }] : [] }),
    format: (_path, text) => text.replace(/x=1/g, "x = 1"),
  };
  const reply = async (m: string, p: any, att?: Uint8Array) => {
    rt.calls.push([m, p]);
    if (m === "fs.read") return { r: { revision: `r:${files[p.path]}`, binary: false }, att: enc(files[p.path]) };
    if (m === "fs.write") {
      files[p.path] = p.content;
      return { r: { revision: `r:${p.content}` } };
    }
    if (m === "code.lint") return { r: { path: p.path, revision: `r:${files[p.path]}`, truncated: false, ...rt.lint(p.path, files[p.path]) } };
    if (m === "code.format") {
      const out = rt.format(p.path, dec(att));
      return out === dec(att) ? { r: { tool: "ruff", changed: false } } : { r: { tool: "ruff", changed: true }, att: enc(out) };
    }
    return { r: {} };
  };
  setTransport({ request: reply, call: async (m: string, p: any, att?: Uint8Array) => (await reply(m, p, att)).r } as any);
  set({ info: INFO as any, tabs: [], activeTab: null, problems: {}, output: [], toasts: [], settings: { ...DEFAULT_SETTINGS, autosave: false } });
  return rt;
}

const messages = (state: EditorState) => {
  const out: string[] = [];
  forEachDiagnostic(state, (d, from, to) => out.push(`${from}-${to} ${d.severity} ${d.message}`));
  return out;
};
const type = (key: string, insert: string, from = 0) => {
  const b = buffers.get(key)!;
  const tr = b.state.update({ changes: { from, insert } });
  b.state = tr.state;
  set((s) => ({ tabs: s.tabs.map((t) => (t.key === key ? { ...t, dirty: true } : t)) }));
};

afterEach(async () => {
  for (const t of get().tabs) {
    set((s) => ({ tabs: s.tabs.map((x) => ({ ...x, dirty: false })) }));
    await closeTab(t.key);
  }
  setTransport(null);
});

describe("positions", () => {
  it("counts columns in characters and stays inside the document", () => {
    const doc = Text.of(["import os", 's = "😀é" ; y = name', ""]);
    expect(offsetOf(doc, 1, 8)).toBe(7);
    // The emoji is one character for the linter and two units for the editor.
    expect(offsetOf(doc, 2, 10)).toBe(doc.line(2).from + 10);
    expect(doc.sliceString(offsetOf(doc, 2, 10), offsetOf(doc, 2, 11))).toBe(";");
    expect(offsetOf(doc, 2, 999)).toBe(doc.line(2).to);
    expect(offsetOf(doc, 99, 1)).toBe(doc.length);
    expect(offsetOf(doc, 0, 0)).toBe(0);
    expect(offsetOf(doc, NaN, 1)).toBe(0);
  });

  it("turns problems into editor diagnostics", () => {
    const doc = Text.of(["import os", "x = y"]);
    const source = "ruff";
    expect(locate(doc, [
      { line: 1, col: 8, endLine: 1, endCol: 10, severity: "warning", code: "F401", message: "unused", source },
      { line: 2, col: 5, endLine: 2, endCol: 6, severity: "error", code: null, message: "undefined", source },
      { line: 9, col: 9, endLine: 1, endCol: 1, severity: "error", code: null, message: "past the end", source },
    ]).map(toDiagnostic)).toEqual([
      { from: 7, to: 9, severity: "warning", message: "unused (F401)", source },
      { from: 14, to: 15, severity: "error", message: "undefined", source },
      { from: 15, to: 15, severity: "error", message: "past the end", source },
    ]);
  });

  it("counts a place the way the linter does", () => {
    const doc = Text.of(["import os", 's = "😀é" ; y = name']);
    for (const [line, col] of [[1, 1], [1, 8], [2, 1], [2, 10], [2, 19]]) expect(placeOf(doc, offsetOf(doc, line, col))).toEqual({ line, col });
  });

  it("knows which files have a linter and a formatter", () => {
    expect([lintable("a.py"), lintable("stubs/a.PYI"), lintable("a.rs"), lintable("a.pyc")]).toEqual([true, true, false, false]);
    expect([formattable("a.py"), formattable("src/main.rs"), formattable("a.md")]).toEqual([true, true, false]);
  });

  it("counts errors and warnings over all files", () => {
    const item = (severity: "error" | "warning") => ({ line: 1, col: 1, endLine: 1, endCol: 1, severity, code: null, message: "", source: "ruff" });
    expect(problemCounts({
      a: { root: "work", path: "a.py", tool: "ruff", items: [item("error"), item("warning")] },
      b: { root: "work", path: "b.py", tool: "ruff", items: [item("warning")] },
    })).toEqual({ errors: 1, warnings: 2 });
  });
});

describe("two tools, one list", () => {
  const text = "import os\nx: int = 'a'\nprint(nme)\n";
  const doc = Text.of(text.split("\n"));
  const at = (word: string, p: Partial<Found>): Found => {
    const from = text.indexOf(word);
    return { from, to: from + word.length, severity: "warning", code: null, message: "", source: "ruff", ...p };
  };
  const server = (word: string, code: string | null, message: string, p: Partial<Found> = {}) => at(word, { source: "basedpyright", severity: "error", code, message, ...p });
  const list = (found: Found[]) => found.map((p) => `${p.source} ${p.code}`);

  it("shows a mistake that both report once, and everything else", () => {
    const lint = [at("os", { code: "F401", message: "`os` imported but unused" }), at("nme", { code: "F821", message: "Undefined name `nme`" })];
    const found = merge(doc, { doc, found: lint }, { doc, found: [
      server("'a'", "reportAssignmentType", 'Type "str" is not assignable to declared type "int"'),
      server("nme", "reportUndefinedVariable", '"nme" is not defined'),
      server("os", "reportUnusedImport", 'Import "os" is not accessed'),
    ] });
    expect(list(found)).toEqual(["ruff F401", "basedpyright reportAssignmentType", "ruff F821"]);
  });

  it("keeps the same rule at another place, and another rule at the same place", () => {
    const lint = [at("os", { code: "F821", message: "Undefined name `os`" })];
    expect(list(merge(doc, { doc, found: lint }, { doc, found: [
      server("nme", "reportUndefinedVariable", '"nme" is not defined'),
      server("os", "reportMissingImports", 'Import "os" could not be resolved'),
    ] }))).toEqual(["ruff F821", "basedpyright reportMissingImports", "basedpyright reportUndefinedVariable"]);
  });

  it("knows equal codes, equal messages and one syntax error on a line", () => {
    const lint = [
      at("os", { code: "E501", message: "Line too long" }),
      at("nme", { code: "X1", message: "undefined name `nme`" }),
      at("x", { code: "invalid-syntax", severity: "error", message: "Expected an expression" }),
    ];
    expect(list(merge(doc, { doc, found: lint }, { doc, found: [
      server("os", "E501", "line too long (120 > 79 characters)"),
      server("nme", null, "undefined name 'nme'"),
      server("int", null, "Expected expression"),
    ] }))).toEqual(["ruff E501", "ruff invalid-syntax", "ruff X1"]);
  });

  it("pairs a redefinition with the first definition it names", () => {
    const twice = Text.of(["def f(): pass", "def f(): pass", "def g(): pass"]);
    const lint: Found = { from: twice.line(2).from + 4, to: twice.line(2).from + 5, severity: "warning", code: "F811", message: "Redefinition of unused `f` from line 1", source: "ruff" };
    const obscured = (line: number): Found => ({ ...lint, from: twice.line(line).from + 4, to: twice.line(line).from + 5, code: "reportRedeclaration", message: "obscured", source: "basedpyright" });
    expect(list(merge(twice, { doc: twice, found: [lint] }, { doc: twice, found: [obscured(1), obscured(3)] }))).toEqual(["ruff F811", "basedpyright reportRedeclaration"]);
  });

  it("moves what was found with the text, and drops what was edited away", () => {
    const lint = { doc, found: [at("os", { code: "F401" }), at("nme", { code: "F821" })] };
    const later = Text.of(text.replace("import os\n", "# note\n").split("\n"));
    const found = merge(later, lint);
    expect(list(found)).toEqual(["ruff F821"]);
    expect(later.sliceString(found[0].from, found[0].to)).toBe("nme");
  });
});

describe("formatting as edits", () => {
  it("reaches the formatted text and keeps the cursor on its word", () => {
    const before = "x=1\ndef f( a,b ):\n  return a+b\n";
    const after = "x = 1\n\n\ndef f(a, b):\n    return a + b\n";
    const at = before.indexOf("return") + 3;
    const state = EditorState.create({ doc: before, selection: EditorSelection.cursor(at) });
    const next = state.update({ changes: editsBetween(before, after) }).state;
    expect(next.doc.toString()).toBe(after);
    expect(next.selection.main.head).toBe(after.indexOf("return") + 3);
  });

  it("has nothing to do for equal texts", () => {
    expect(editsBetween("same\n", "same\n")).toEqual([]);
  });
});

describe("lint", () => {
  it("checks a file when it is opened and after each save", async () => {
    const rt = runtime({ "a.py": "import os\n" });
    await openFile("work", "a.py");
    await settle();
    const key = keyOf("work", "a.py");
    expect(get().problems[key]).toMatchObject({ path: "a.py", tool: "ruff", items: [{ line: 1, col: 8, code: "F401", severity: "warning" }] });
    expect(messages(buffers.get(key)!.state)).toEqual(["7-9 warning `os` imported but unused (F401)"]);

    // Fix it and save: the problem goes away.
    type(key, "print(os.name)\n", 10);
    expect(await save(key)).toBe(true);
    await settle();
    expect(get().problems[key].items).toEqual([]);
    expect(diagnosticCount(buffers.get(key)!.state)).toBe(0);
    expect(rt.calls.filter(([m]) => m === "code.lint").length).toBe(2);

    await closeTab(key);
    expect(get().problems[key]).toBeUndefined();
  });

  it("does not ask for files without a linter, and says why nothing is shown", async () => {
    const rt = runtime({ "notes.md": "# notes\n", "a.py": "import os\n" });
    await openFile("work", "notes.md");
    await settle();
    expect(rt.calls.some(([m]) => m === "code.lint")).toBe(false);

    rt.lint = () => ({ tool: null, problems: [], hint: "Install ruff in the notebook's environment (pip install ruff) to see problems in Python files." });
    await openFile("work", "a.py");
    await settle();
    expect(get().problems[keyOf("work", "a.py")]).toMatchObject({ tool: null, items: [], note: expect.stringContaining("pip install ruff") });

    // A linter that fails is a note too, never a dialog.
    rt.lint = () => { throw new RpcError({ code: "command_failed", message: "ruff could not check a.py: bad configuration" }); };
    await lintBuffer(keyOf("work", "a.py"));
    expect(get().problems[keyOf("work", "a.py")].note).toContain("bad configuration");
    expect(get().toasts).toEqual([]);
  });

  it("drops an answer that is out of date", async () => {
    const rt = runtime({ "a.py": "x = 1\n" });
    await openFile("work", "a.py");
    await settle();
    const key = keyOf("work", "a.py");
    expect(get().problems[key].items).toEqual([]);

    // The file changed on disk (an agent edited it) and the buffer does not show that text.
    rt.files["a.py"] = "import os\n";
    await lintBuffer(key);
    expect(get().problems[key].items).toEqual([]);

    // Two checks at once: only the later answer is shown.
    rt.files["a.py"] = "x = 1\n";
    let n = 0;
    const answers = [
      { tool: "ruff", problems: [{ line: 1, col: 1, end_line: 1, end_col: 2, severity: "error", code: "OLD", message: "first" }] },
      { tool: "ruff", problems: [{ line: 1, col: 1, end_line: 1, end_col: 2, severity: "error", code: "NEW", message: "second" }] },
    ];
    rt.lint = () => answers[n++];
    await Promise.all([lintBuffer(key), lintBuffer(key)]);
    expect(get().problems[key].items.map((p) => p.code)).toEqual(["NEW"]);
  });

  it("follows the setting: off clears, on checks again", async () => {
    runtime({ "a.py": "import os\n" });
    await openFile("work", "a.py");
    await settle();
    const key = keyOf("work", "a.py");
    expect(get().problems[key].items.length).toBe(1);

    set((s) => ({ settings: { ...s.settings, lint: false } }));
    expect(get().problems[key]).toBeUndefined();
    expect(diagnosticCount(buffers.get(key)!.state)).toBe(0);

    set((s) => ({ settings: { ...s.settings, lint: true } }));
    await settle();
    expect(get().problems[key].items.length).toBe(1);
    expect(diagnosticCount(buffers.get(key)!.state)).toBe(1);
  });
});

describe("format", () => {
  it("edits the buffer and writes nothing", async () => {
    const rt = runtime({ "a.py": "x=1\n" });
    await openFile("work", "a.py");
    const key = keyOf("work", "a.py");
    expect(await formatBuffer(key)).toBe(true);
    expect(buffers.get(key)!.state.doc.toString()).toBe("x = 1\n");
    expect(get().tabs.find((t) => t.key === key)!.dirty).toBe(true);
    expect(rt.files["a.py"]).toBe("x=1\n");
    expect(rt.calls.some(([m]) => m === "fs.write")).toBe(false);

    // Already formatted: no edit.
    const state = buffers.get(key)!.state;
    expect(await formatBuffer(key)).toBe(true);
    expect(buffers.get(key)!.state).toBe(state);
  });

  it("formats on Save when asked to, never on autosave", async () => {
    const rt = runtime({ "a.py": "y = 2\n" });
    await openFile("work", "a.py");
    const key = keyOf("work", "a.py");
    type(key, "x=1\n");

    await save(key);
    expect(rt.files["a.py"]).toBe("x=1\ny = 2\n");
    expect(rt.calls.some(([m]) => m === "code.format")).toBe(false);

    set((s) => ({ settings: { ...s.settings, formatOnSave: true } }));
    type(key, "x=1\n");
    await save(key, { quiet: true });
    expect(rt.files["a.py"]).toBe("x=1\nx=1\ny = 2\n");
    expect(rt.calls.some(([m]) => m === "code.format")).toBe(false);

    type(key, "# more\n");
    await save(key);
    expect(rt.files["a.py"]).toBe("# more\nx = 1\nx = 1\ny = 2\n");
    expect(buffers.get(key)!.state.doc.toString()).toBe(rt.files["a.py"]);
    expect(get().tabs.find((t) => t.key === key)!.dirty).toBe(false);
  });

  it("saves unformatted when the formatter fails", async () => {
    const rt = runtime({ "a.py": "x = 1\n" });
    set((s) => ({ settings: { ...s.settings, formatOnSave: true } }));
    rt.format = () => { throw new RpcError({ code: "command_failed", message: "ruff could not format a.py: error: Failed to parse" }); };
    await openFile("work", "a.py");
    const key = keyOf("work", "a.py");
    type(key, "def f(:\n");
    expect(await save(key)).toBe(true);
    expect(rt.files["a.py"]).toBe("def f(:\nx = 1\n");
    expect(get().output.some((o) => o.text.includes("saved without formatting") && o.text.includes("Failed to parse"))).toBe(true);
    expect(get().toasts.some((t) => t.level === "error")).toBe(false);

    // Asked for by hand, the failure is shown.
    expect(await formatBuffer(key)).toBe(false);
    expect(get().toasts.some((t) => t.level === "error" && t.text.includes("Failed to parse"))).toBe(true);
  });

  it("leaves text that was typed while the formatter ran", async () => {
    const rt = runtime({ "a.py": "x=1\n" });
    await openFile("work", "a.py");
    const key = keyOf("work", "a.py");
    rt.format = (_p, text) => {
      type(key, "# typed\n");
      return text.replace("x=1", "x = 1");
    };
    expect(await formatBuffer(key)).toBe(false);
    expect(buffers.get(key)!.state.doc.toString()).toBe("# typed\nx=1\n");
  });
});
