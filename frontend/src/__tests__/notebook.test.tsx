import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { highlightCode } from "../lib/editor";
import { closeTab, openFile, viewerFor } from "../lib/files";
import { MAX_CELLS, MAX_TEXT, parseNotebook, plain } from "../lib/notebook";
import { get, set, setTransport } from "../lib/store";
import { EditorArea } from "../views/EditorArea";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

// A 1x1 PNG.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const nb = (cells: any[], metadata: any = { kernelspec: { display_name: "Python 3 (ipykernel)", language: "python" }, language_info: { name: "python" } }) =>
  JSON.stringify({ cells, metadata, nbformat: 4, nbformat_minor: 5 });
const code = (source: any, outputs: any[] = [], execution_count: any = 1) => ({ cell_type: "code", source, outputs, execution_count, metadata: {} });
const out = (text: string) => parseNotebook(nb([code("x", [{ output_type: "display_data", data: JSON.parse(text), metadata: {} }])])).cells[0].outputs[0];

afterEach(async () => {
  for (const t of [...get().tabs]) await closeTab(t.key);
  setTransport(null);
  document.body.replaceChildren();
});

describe("reading a notebook file", () => {
  it("reads cells, sources as text or lines, counts and the kernel", () => {
    const n = parseNotebook(nb([
      { cell_type: "markdown", source: ["# Title\n", "text"], metadata: {} },
      code(["import os\n", "print(1)"], [{ output_type: "stream", name: "stdout", text: ["1\n"] }], 7),
      code("never_run()", [], null),
      { cell_type: "raw", source: "raw text" },
      { cell_type: "something-new", source: "kept as raw" },
    ]));
    expect(n.cells).toEqual([
      { kind: "markdown", source: "# Title\ntext", outputs: [] },
      { kind: "code", source: "import os\nprint(1)", count: 7, outputs: [{ kind: "text", text: "1\n", role: "stdout" }] },
      { kind: "code", source: "never_run()", count: undefined, outputs: [] },
      { kind: "raw", source: "raw text", outputs: [] },
      { kind: "raw", source: "kept as raw", outputs: [] },
    ]);
    expect([n.lang, n.kernel, n.format, n.more]).toEqual(["python", "Python 3 (ipykernel)", "nbformat 4.5", 0]);
    expect(parseNotebook(nb([], {})).lang).toBe("text");
    expect(parseNotebook(nb([], { kernelspec: { language: "R" } })).lang).toBe("text");
  });

  it("says what is wrong with a file that is not a notebook", () => {
    expect(() => parseNotebook("{")).toThrow(/not a notebook: it is not valid JSON/);
    expect(() => parseNotebook("[1]")).toThrow("holds no notebook object");
    expect(() => parseNotebook("null")).toThrow("holds no notebook object");
    expect(() => parseNotebook('{"nbformat": 3, "worksheets": []}')).toThrow(/old format 3/);
    expect(() => parseNotebook('{"nbformat": 4, "cells": {}}')).toThrow(/nbformat 4/);
    expect(() => parseNotebook('{"cells": []}')).toThrow(/nbformat 4/);
  });

  it("survives cells and outputs that are not what the format says", () => {
    const n = parseNotebook(nb([null, 5, "x", { cell_type: "code" }, code(5, "nope" as any), code("a", [null, 3, { output_type: "weird" }, { output_type: "display_data" }, { output_type: "stream", text: { a: 1 } }])]));
    expect(n.cells.map((c) => c.kind)).toEqual(["raw", "raw", "raw", "code", "code", "code"]);
    expect(n.cells[5].outputs.map((o) => o.kind)).toEqual(["note", "note", "note", "note"]);
  });

  it("shows terminal output as plain text", () => {
    expect(plain("\x1b[1;31merror\x1b[0m: bad\n")).toBe("error: bad\n");
    expect(plain("\x1b]0;title\x07shown \x1b[2K\x1b[1Aup")).toBe("shown up");
    // A progress bar: each step is written over the last one.
    expect(plain(" 10%|#   |\r 50%|##  |\r100%|####|\ndone\r\n")).toBe("100%|####|\ndone\n");
    expect(plain("a\r\nb\r")).toBe("a\nb");
    const n = parseNotebook(nb([code("1/0", [{ output_type: "error", ename: "ZeroDivisionError", evalue: "division by zero", traceback: ["\x1b[0;31mZeroDivisionError\x1b[0m", "division by zero"] }]),
      code("x", [{ output_type: "error", ename: "E", evalue: "v" }])]));
    expect(n.cells[0].outputs).toEqual([{ kind: "text", text: "ZeroDivisionError\ndivision by zero", role: "error" }]);
    expect(n.cells[1].outputs).toEqual([{ kind: "text", text: "E: v", role: "error" }]);
  });

  it("bounds what is shown", () => {
    const long = "x".repeat(MAX_TEXT + 1234);
    const n = parseNotebook(nb([code("p", [{ output_type: "stream", name: "stderr", text: long }])]));
    const o = n.cells[0].outputs[0] as any;
    expect(o.role).toBe("stderr");
    expect(o.text.length).toBeLessThan(MAX_TEXT + 100);
    expect(o.text).toContain("1,234 more characters are not shown.");
    const many = parseNotebook(nb(Array.from({ length: MAX_CELLS + 5 }, () => ({ cell_type: "raw", source: "" }))));
    expect([many.cells.length, many.more]).toEqual([MAX_CELLS, 5]);
  });

  it("picks the richest form of an output that is safe to show", () => {
    expect(out(JSON.stringify({ "text/plain": "<Figure>", "image/png": `${PNG.slice(0, 40)}\n${PNG.slice(40)}\n` }))).toEqual({ kind: "image", src: `data:image/png;base64,${PNG}` });
    expect(out(JSON.stringify({ "image/jpeg": PNG, "text/plain": "x" }))).toMatchObject({ kind: "image", src: `data:image/jpeg;base64,${PNG}` });
    expect(out(JSON.stringify({ "text/html": "<table><tr><td>1</td></tr></table>", "text/plain": "1" }))).toMatchObject({ kind: "html" });
    expect(out(JSON.stringify({ "text/markdown": "**b**", "text/plain": "b" }))).toEqual({ kind: "markdown", text: "**b**" });
    expect(out(JSON.stringify({ "text/latex": "$x^2$", "text/plain": "x2" }))).toEqual({ kind: "text", text: "$x^2$", role: "result" });
    expect(out(JSON.stringify({ "application/json": { a: [1] } }))).toEqual({ kind: "text", text: '{\n  "a": [\n    1\n  ]\n}', role: "result" });
    expect(out(JSON.stringify({ "text/plain": ["a\n", "b"] }))).toEqual({ kind: "text", text: "a\nb", role: "result" });
    // A widget or a plot that is drawn by a script: its text form, or a note.
    expect(out(JSON.stringify({ "application/vnd.jupyter.widget-view+json": { model_id: "x" }, "text/plain": "IntSlider(value=1)" }))).toEqual({ kind: "text", text: "IntSlider(value=1)", role: "result" });
    expect(out(JSON.stringify({ "application/vnd.plotly.v1+json": {}, "text/html": "<div></div><script>Plotly.newPlot()</script>" }))).toEqual({ kind: "note", text: "An interactive output (HTML with scripts) is not shown." });
    expect(out(JSON.stringify({ "application/x-thing": "?" }))).toEqual({ kind: "note", text: "An output of type application/x-thing is not shown." });
    expect(out("{}")).toEqual({ kind: "note", text: "An output without data." });
    // The picture's stated size (a high-density figure is stored at twice it).
    const sized = parseNotebook(nb([code("x", [{ output_type: "display_data", data: { "image/png": PNG }, metadata: { "image/png": { width: 320.4, height: "tall" } } }])])).cells[0].outputs[0];
    expect(sized).toEqual({ kind: "image", src: `data:image/png;base64,${PNG}`, width: 320, height: undefined });
  });
});

describe("a notebook is untrusted content", () => {
  it("does not let an image's data leave its attribute", () => {
    // Not base64: no image, the text form instead.
    expect(out(JSON.stringify({ "image/png": 'AAAA" onerror="alert(1)', "text/plain": "fallback" }))).toEqual({ kind: "text", text: "fallback", role: "result" });
    expect(out(JSON.stringify({ "image/png": "javascript:alert(1)" })).kind).toBe("note");
    // SVG is only ever the source of an <img>, where it cannot run scripts.
    const svg = out(JSON.stringify({ "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>' })) as any;
    expect(svg.kind).toBe("image");
    expect(svg.src.startsWith("data:image/svg+xml;charset=utf-8,%3Csvg")).toBe(true);
    expect(svg.src).not.toMatch(/[<>"]/);
  });

  it("sanitizes HTML outputs: no scripts, handlers, styles, forms, frames, remote images or IDE look-alikes", () => {
    const o = out(JSON.stringify({ "text/html": [
      '<style>body{display:none}</style><table border="1" class="dataframe"><tr><th>a</th></tr><tr><td onclick="alert(1)">1</td></tr></table>',
      '<script>alert(2)</script><img src="https://tracker.example/p.png" onerror="alert(3)"><img src="data:image/png;base64,' + PNG + '">',
      '<a href="javascript:alert(4)">x</a><a href="https://ok.example" class="ks-btn primary" id="fake" style="position:fixed">Save</a>',
      '<iframe src="https://e.example"></iframe><form action="https://e.example"><input name="token"><button>Send</button></form>',
      '<svg><script>alert(5)</script></svg><math><mtext><script>alert(6)</script></mtext></math><div class="ks-toast error">Session expired</div>',
    ].join("") })) as any;
    expect(o.kind).toBe("html");
    expect(o.html).not.toMatch(/<script|onclick|onerror|javascript:|<iframe|<form|<input|<button|<style|tracker\.example|class=|id=|style=/i);
    expect(o.html).toContain("<table");
    expect(o.html).toContain(`src="data:image/png;base64,${PNG}"`);
    expect(o.html).toMatch(/href="https:\/\/ok\.example"/);
    expect(o.html).toContain('rel="noopener noreferrer nofollow"');
  });

  it("resolves pasted pictures in Markdown cells, and nothing else", () => {
    const md = (source: string, attachments: any) => parseNotebook(nb([{ cell_type: "markdown", source, attachments }])).cells[0].source;
    expect(md("![a](attachment:fig%201.png) ![b](attachment:missing.png)", { "fig 1.png": { "image/png": PNG } }))
      .toBe(`![a](data:image/png;base64,${PNG}) ![b](attachment:missing.png)`);
    // A bundle cannot smuggle markup or a script-capable image into the cell.
    expect(md("![a](attachment:x.png)", { "x.png": { "image/png": 'A") <script>' } })).toBe("![a](attachment:x.png)");
    expect(md("![a](attachment:x.svg)", { "x.svg": { "image/svg+xml": "<svg/>" } })).toBe("![a](attachment:x.svg)");
    expect(md("no pictures", { "x.png": { "image/png": PNG } })).toBe("no pictures");
  });
});

describe("colouring code outside an editor", () => {
  const pieces = (text: string, lang: any) => {
    const got: string[] = [];
    highlightCode(text, lang, (t, cls) => got.push(cls ? `${cls}:${t}` : t), () => got.push("\n"));
    return got;
  };
  it("gives tokens the editor's classes and keeps every character", () => {
    const src = 'import os\n\ndef f(x):\n    return "a"  # note\n';
    const got = pieces(src, "python");
    expect(got).toContain("ks-tok-keyword:import");
    expect(got).toContain("ks-tok-keyword:def");
    expect(got).toContain('ks-tok-string:"a"');
    expect(got).toContain("ks-tok-comment:# note");
    expect(got.map((p) => p.replace(/^ks-tok-[a-z]+(?: ks-tok-[a-z]+)*:/, "")).join("")).toBe(src);
    expect(pieces("a\n\nb", "text")).toEqual(["a", "\n", "\n", "b"]);
    expect(pieces("echo hi", "bash").join("").replace(/ks-tok-[a-z]+:/g, "")).toBe("echo hi");
  });
});

describe("the notebook view", () => {
  const FILE = nb([
    { cell_type: "markdown", source: "# Report\n\n<script>window.pwned = 1</script>Some *text*." },
    code("import pandas as pd\ndf.head()", [
      { output_type: "stream", name: "stdout", text: "loading\n" },
      { output_type: "execute_result", data: { "text/html": '<table class="dataframe"><tr><td>42</td></tr></table><img src=x onerror="window.pwned = 2">', "text/plain": "42" }, metadata: {}, execution_count: 3 },
      { output_type: "display_data", data: { "image/png": PNG, "text/plain": "<Figure>" }, metadata: {} },
      { output_type: "error", ename: "ValueError", evalue: "bad", traceback: ["\x1b[31mValueError\x1b[0m: bad"] },
    ], 3),
  ]);
  function runtime(files: Record<string, string>) {
    const calls: string[] = [];
    const enc = (s: string) => new TextEncoder().encode(s);
    const reply = async (m: string, p: any) => {
      calls.push(m);
      if (m === "fs.stat") return { r: { size: enc(files[p.path]).length } };
      if (m === "fs.read_chunk") return { r: {}, att: enc(files[p.path]).subarray(p.offset, p.offset + p.length) };
      if (m === "fs.read") return { r: { revision: "r1", binary: false }, att: enc(files[p.path]) };
      if (m === "code.lint") return { r: { path: p.path, revision: "r1", tool: null, problems: [], truncated: false } };
      return { r: {} };
    };
    setTransport({ request: reply, call: async (m: string, p: any) => (await reply(m, p)).r, note: () => {} } as any);
    set({ info: { welcome: { roots: [{ id: "work", label: "Work", path: "/w", writable: true }], features: { terminal: { enabled: true } } } } as any, tabs: [], activeTab: null, problems: {}, toasts: [], dialog: null });
    return calls;
  }
  const settle = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

  it("opens .ipynb files rendered, with the text one click away", async () => {
    expect(viewerFor("a/Report.IPYNB")).toBe("notebook");
    runtime({ "report.ipynb": FILE });
    await openFile("work", "report.ipynb");
    expect(get().tabs.map((t) => [t.key, t.kind])).toEqual([["notebook:work:report.ipynb", "notebook"]]);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(<EditorArea />));
    await settle();

    expect(host.querySelector(".ks-nb-cell.markdown h1")!.textContent).toBe("Report");
    expect(host.querySelector(".ks-nb-prompt")!.textContent).toBe("[3]:");
    expect(host.querySelector(".ks-nb-code")!.textContent).toBe("import pandas as pd\ndf.head()");
    expect(host.querySelector(".ks-nb-code .ks-tok-keyword")!.textContent).toBe("import");
    expect([...host.querySelectorAll(".ks-nb-text")].map((e) => [e.className, e.textContent])).toEqual([
      ["ks-nb-text stdout", "loading\n"], ["ks-nb-text error", "ValueError: bad"],
    ]);
    expect(host.querySelector(".ks-nb-html td")!.textContent).toBe("42");
    expect(host.querySelector<HTMLImageElement>(".ks-nb-image")!.getAttribute("src")).toBe(`data:image/png;base64,${PNG}`);
    expect(host.querySelector(".ks-editor-toolbar")!.textContent).toContain("Read-only: saved outputs, nothing runs · 2 cells · Python 3 (ipykernel)");
    // Nothing from the file ran, and nothing of it can.
    expect((window as any).pwned).toBeUndefined();
    expect(host.querySelector(".ks-notebook script, .ks-notebook [onerror], .ks-notebook [onclick]")).toBeNull();

    await act(async () => { [...host.querySelectorAll("button")].find((b) => b.textContent === "Open as text")!.click(); });
    await settle();
    expect(get().tabs.map((t) => [t.key, t.kind])).toEqual([["notebook:work:report.ipynb", "notebook"], ["work:report.ipynb", "file"]]);
    expect(get().activeTab).toBe("work:report.ipynb");
    act(() => root.unmount());
  });

  it("opens the text when a place in the file is asked for (a search result)", async () => {
    runtime({ "report.ipynb": FILE });
    await openFile("work", "report.ipynb", { line: 3 });
    expect(get().tabs.map((t) => t.kind)).toEqual(["file"]);
  });

  it("says why a file cannot be shown, and still offers its text", async () => {
    runtime({ "old.ipynb": '{"nbformat": 3, "worksheets": []}' });
    await openFile("work", "old.ipynb");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(<EditorArea />));
    await settle();
    expect(host.querySelector(".ks-notebook")!.textContent).toContain("old format 3");
    expect([...host.querySelectorAll("button")].some((b) => b.textContent === "Open as text")).toBe(true);
    act(() => root.unmount());
  });
});
