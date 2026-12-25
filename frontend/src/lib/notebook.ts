// A saved Jupyter notebook (.ipynb, nbformat 4) as something to show: its
// cells and the outputs stored in the file. Everything in the file is
// untrusted. Nothing here runs code, and HTML outputs leave sanitized.

import type { Lang } from "./editor";
import { safeHtml } from "./html";

export type Output =
  | { kind: "text"; text: string; role: "stdout" | "stderr" | "error" | "result" }
  | { kind: "image"; src: string; width?: number; height?: number }
  /** Already sanitized. */
  | { kind: "html"; html: string }
  | { kind: "markdown"; text: string }
  /** Something that is not shown, and why. */
  | { kind: "note"; text: string };

export interface Cell {
  kind: "markdown" | "code" | "raw";
  source: string;
  /** A code cell's execution count, when it was run. */
  count?: number;
  outputs: Output[];
}

export interface Notebook {
  cells: Cell[];
  /** Cells of the file that are not shown, beyond MAX_CELLS. */
  more: number;
  lang: Lang;
  /** "Python 3 (ipykernel)" */
  kernel: string | null;
  format: string;
}

export const MAX_CELLS = 2000;
/** Characters of one text output that are shown. */
export const MAX_TEXT = 200_000;

const str = (v: unknown): string => (typeof v === "string" ? v : Array.isArray(v) ? v.filter((x) => typeof x === "string").join("") : "");

const LANGS: Record<string, Lang> = { python: "python", javascript: "javascript", typescript: "typescript", rust: "rust", bash: "bash", shell: "bash", sh: "bash", "c++": "cpp", cpp: "cpp", c: "cpp" };

/**
 * Terminal output as plain text: escape sequences (colours, cursor moves)
 * are dropped, and a line that was written over itself with carriage
 * returns, like a progress bar, is its last version.
 */
export function plain(text: string): string {
  const s = text.replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-_]/g, "").replace(/\r\n/g, "\n");
  return s.includes("\r") ? s.split("\n").map((line) => line.slice(line.replace(/\r+$/, "").lastIndexOf("\r") + 1).replace(/\r+$/, "")).join("\n") : s;
}

function capped(text: string): string {
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}\n… ${(text.length - MAX_TEXT).toLocaleString("en-US")} more characters are not shown.` : text;
}

const RASTER = ["image/png", "image/jpeg", "image/gif", "image/webp"];

function size(meta: any, mime: string): { width?: number; height?: number } {
  const ok = (n: unknown) => (typeof n === "number" && n >= 1 && n <= 20000 ? Math.round(n) : undefined);
  const m = meta && typeof meta === "object" ? meta[mime] : null;
  return m && typeof m === "object" ? { width: ok(m.width), height: ok(m.height) } : {};
}

/** An image of the bundle as a data: URL, or null. Shown through <img>, where SVG cannot run scripts or load anything. */
function image(data: Record<string, unknown>, meta: unknown): Output | null {
  const svg = str(data["image/svg+xml"]);
  if (svg) return { kind: "image", src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`, ...size(meta, "image/svg+xml") };
  for (const mime of RASTER) {
    const b64 = str(data[mime]).replace(/\s+/g, "");
    if (b64 && /^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return { kind: "image", src: `data:${mime};base64,${b64}`, ...size(meta, mime) };
  }
  return null;
}

/** Whether sanitized markup still shows anything. */
function visible(html: string): boolean {
  const doc = new DOMParser().parseFromString(html, "text/html");
  return !!doc.body.textContent?.trim() || !!doc.body.querySelector("img, table, hr");
}

/** The best form of a display bundle that can be shown safely. */
function display(data: unknown, meta: unknown): Output {
  if (!data || typeof data !== "object") return { kind: "note", text: "An output without data." };
  const d = data as Record<string, unknown>;
  const html = str(d["text/html"]);
  if (html) {
    const clean = safeHtml(html.slice(0, 2_000_000));
    if (visible(clean)) return { kind: "html", html: clean };
  }
  const md = str(d["text/markdown"]);
  if (md) return { kind: "markdown", text: md };
  const img = image(d, meta);
  if (img) return img;
  const latex = str(d["text/latex"]);
  if (latex) return { kind: "text", text: capped(latex), role: "result" };
  if (d["application/json"] !== undefined) return { kind: "text", text: capped(JSON.stringify(d["application/json"], null, 2) ?? ""), role: "result" };
  if (typeof d["text/plain"] === "string" || Array.isArray(d["text/plain"])) return { kind: "text", text: capped(plain(str(d["text/plain"]))), role: "result" };
  const types = Object.keys(d);
  if (html) return { kind: "note", text: "An interactive output (HTML with scripts) is not shown." };
  return { kind: "note", text: types.length ? `An output of type ${types.join(", ").slice(0, 200)} is not shown.` : "An output without data." };
}

function output(o: any): Output {
  if (!o || typeof o !== "object") return { kind: "note", text: "An output that is not in the notebook format." };
  switch (o.output_type) {
    case "stream": return { kind: "text", text: capped(plain(str(o.text))), role: o.name === "stderr" ? "stderr" : "stdout" };
    case "error": {
      const trace = Array.isArray(o.traceback) ? o.traceback.filter((x: unknown) => typeof x === "string").join("\n") : "";
      return { kind: "text", text: capped(plain(trace || `${str(o.ename)}: ${str(o.evalue)}`)), role: "error" };
    }
    case "execute_result": case "display_data": case "update_display_data": return display(o.data, o.metadata);
    default: return { kind: "note", text: `An output of kind ${String(o.output_type).slice(0, 60)} is not shown.` };
  }
}

/** Pictures pasted into a Markdown cell: `![x](attachment:name.png)` becomes a data: URL. */
function withAttachments(source: string, attachments: unknown): string {
  if (!attachments || typeof attachments !== "object" || !source.includes("attachment:")) return source;
  return source.replace(/\(attachment:([^)\s]+)\)/g, (whole, name) => {
    const bundle = (attachments as Record<string, unknown>)[decodeURIComponentSafe(name)];
    const img = bundle && typeof bundle === "object" ? image(bundle as Record<string, unknown>, null) : null;
    // The Markdown sanitizer lets only raster images through as data: URLs.
    return img && img.kind === "image" && !img.src.startsWith("data:image/svg") ? `(${img.src})` : whole;
  });
}

function decodeURIComponentSafe(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** Reads a notebook file. Throws an Error that says what is wrong with it. */
export function parseNotebook(text: string): Notebook {
  let nb: any;
  try {
    nb = JSON.parse(text);
  } catch (e) {
    throw new Error(`This file is not a notebook: it is not valid JSON (${(e as Error).message}).`);
  }
  if (!nb || typeof nb !== "object" || Array.isArray(nb)) throw new Error("This file is not a notebook: it holds no notebook object.");
  if (nb.nbformat !== 4 || !Array.isArray(nb.cells)) {
    throw new Error(typeof nb.nbformat === "number" && nb.nbformat < 4
      ? `This notebook is in the old format ${nb.nbformat}, which is not shown. Open it in Jupyter once to convert it.`
      : "This file is not a notebook in a format that can be shown (nbformat 4).");
  }
  const meta = nb.metadata && typeof nb.metadata === "object" ? nb.metadata : {};
  const name = String(meta.language_info?.name ?? meta.kernelspec?.language ?? "").toLowerCase();
  const cells: Cell[] = nb.cells.slice(0, MAX_CELLS).map((c: any): Cell => {
    const source = str(c?.source);
    if (c?.cell_type === "markdown") return { kind: "markdown", source: withAttachments(source, c.attachments), outputs: [] };
    if (c?.cell_type !== "code") return { kind: "raw", source, outputs: [] };
    return {
      kind: "code", source,
      count: typeof c.execution_count === "number" ? c.execution_count : undefined,
      outputs: (Array.isArray(c.outputs) ? c.outputs : []).map(output).filter((o: Output) => o.kind !== "text" || o.text !== ""),
    };
  });
  return {
    cells, more: Math.max(0, nb.cells.length - MAX_CELLS),
    lang: LANGS[name] ?? "text",
    kernel: typeof meta.kernelspec?.display_name === "string" ? meta.kernelspec.display_name.slice(0, 80) : null,
    format: `nbformat ${nb.nbformat}${typeof nb.nbformat_minor === "number" ? `.${nb.nbformat_minor}` : ""}`,
  };
}
