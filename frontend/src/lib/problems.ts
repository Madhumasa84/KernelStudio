// Problems: what the installed linter and the language server say about the
// open files, and the installed formatter's answer for a buffer. The runtime
// runs the tools (crates/ks-runtime/src/code.rs and lsp.rs); this is the
// linter's and formatter's client plus the arithmetic that turns the answers
// into editor positions and edits, and two lists of problems into one.

import type { Diagnostic } from "@codemirror/lint";
import { diff } from "@codemirror/merge";
import { ChangeSet, type ChangeSpec, type Text } from "@codemirror/state";
import { rpc, set } from "./store";
import { errorText } from "./transport";

export interface Problem {
  /** Lines and columns count from 1; columns count characters. */
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  severity: "error" | "warning";
  code: string | null;
  message: string;
  /** The tool that reported it. */
  source: string;
}

/** A problem at its offsets in a text. */
export type Found = Pick<Problem, "severity" | "code" | "message" | "source"> & { from: number; to: number };

/** What one tool found in one text of a file. */
export interface Report {
  doc: Text;
  found: Found[];
  truncated?: boolean;
}

export interface FileProblems {
  root: string;
  path: string;
  /** The linter that checked the file; null when none did. */
  tool: string | null;
  items: Problem[];
  truncated?: boolean;
  /** Why there is nothing to show: no linter installed, or it failed. */
  note?: string;
  /** Revision of the file that was checked. */
  revision?: string;
}

/** Files the runtime has a linter or a formatter for. */
export const lintable = (path: string) => /\.pyi?$/i.test(path);
export const formattable = (path: string) => /\.(pyi?|rs)$/i.test(path);

/** Lint a file as it is on disk. A failure is an answer too: a note. */
export async function requestLint(root: string, path: string): Promise<FileProblems> {
  try {
    const r = await rpc().call("code.lint", { root, path });
    return {
      root, path, tool: r.tool ?? null, truncated: Boolean(r.truncated), note: r.hint ?? undefined, revision: r.revision,
      items: (r.problems ?? []).map((p: any) => ({
        line: p.line, col: p.col, endLine: p.end_line, endCol: p.end_col,
        severity: p.severity === "error" ? "error" : "warning", code: p.code ?? null, message: String(p.message ?? ""), source: r.tool ?? "",
      })),
    };
  } catch (e) {
    return { root, path, tool: null, items: [], note: errorText(e) };
  }
}

/** Format text with the installed formatter. Null means it is already formatted. */
export async function requestFormat(root: string, path: string, text: string): Promise<{ tool: string; text: string | null }> {
  const res = await rpc().request("code.format", { root, path }, new TextEncoder().encode(text));
  return { tool: res.r.tool, text: res.r.changed ? new TextDecoder().decode(res.att ?? new Uint8Array()) : null };
}

export function setProblems(key: string, found: FileProblems | null) {
  set((s) => {
    const { [key]: _old, ...rest } = s.problems;
    return { problems: found ? { ...rest, [key]: found } : rest };
  });
}

export function problemCounts(files: Record<string, FileProblems>): { errors: number; warnings: number } {
  let errors = 0, warnings = 0;
  for (const f of Object.values(files)) for (const p of f.items) p.severity === "error" ? errors++ : warnings++;
  return { errors, warnings };
}

/** Offset of a line and column in a document, kept inside it. */
export function offsetOf(doc: Text, line: number, col: number): number {
  const l = doc.line(Math.min(Math.max(Math.trunc(line) || 1, 1), doc.lines));
  // The linter counts characters; the editor counts UTF-16 units.
  let off = 0, left = col - 1;
  for (const ch of l.text) {
    if (left-- <= 0) break;
    off += ch.length;
  }
  return l.from + off;
}

/** Line and column of an offset, as `offsetOf` counts them. */
export function placeOf(doc: Text, offset: number): { line: number; col: number } {
  const l = doc.lineAt(offset);
  return { line: l.number, col: [...l.text.slice(0, offset - l.from)].length + 1 };
}

/** The linter's answer about a text, by offset. */
export function locate(doc: Text, items: Problem[]): Found[] {
  return items.map(({ line, col, endLine, endCol, ...p }) => {
    const from = offsetOf(doc, line, col);
    return { ...p, from, to: Math.max(from, offsetOf(doc, endLine, endCol)) };
  });
}

export function toProblem(doc: Text, { from, to, ...p }: Found): Problem {
  const end = placeOf(doc, to);
  return { ...placeOf(doc, from), endLine: end.line, endCol: end.col, ...p };
}

export function toDiagnostic(p: Found): Diagnostic {
  return { from: p.from, to: p.to, severity: p.severity, source: p.source, message: p.code ? `${p.message} (${p.code})` : p.message };
}

export function changesBetween(from: Text, to: Text): ChangeSet {
  return ChangeSet.of(from.eq(to) ? [] : editsBetween(from.toString(), to.toString()), from.length);
}

/** A report's problems in a later text; those whose words are gone are left out. */
function moved({ doc: old, found }: Report, doc: Text): Found[] {
  if (!found.length || old.eq(doc)) return found;
  const changes = changesBetween(old, doc);
  return found
    .map((p) => ({ ...p, from: changes.mapPos(p.from, 1), to: changes.mapPos(p.to, -1), empty: p.from === p.to }))
    .filter((p) => p.from < p.to || p.empty)
    .map(({ empty: _, ...p }) => ({ ...p, to: Math.max(p.from, p.to) }));
}

/** Rules under which ruff and basedpyright report the same mistake. */
const SAME_RULE: Record<string, string> = {
  B018: "reportUnusedExpression",
  F401: "reportUnusedImport",
  F403: "reportWildcardImportFromLibrary",
  F405: "reportUndefinedVariable",
  F631: "reportAssertAlwaysTrue",
  F811: "reportRedeclaration",
  F821: "reportUndefinedVariable",
  F822: "reportUnsupportedDunderAll",
  F823: "reportUnboundVariable",
  F841: "reportUnusedVariable",
  N804: "reportSelfClsParameterName",
  N805: "reportSelfClsParameterName",
  W605: "reportInvalidStringEscapeSequence",
};
const isSyntax = (p: Found) => p.severity === "error" && (!p.code || p.code === "invalid-syntax");
const words = (message: string) => message.toLowerCase().replace(/[`'"]/g, "");

/** Whether the language server says what the linter already said. */
function same(doc: Text, lint: Found, server: Found): boolean {
  const line = (at: number) => doc.lineAt(at).number;
  if (isSyntax(lint) && isSyntax(server)) return line(lint.from) === line(server.from);
  const rule = !!lint.code && (lint.code === server.code || SAME_RULE[lint.code] === server.code);
  // Of two definitions ruff marks the second and names the line of the first,
  // which is the one basedpyright marks.
  if (rule && lint.code === "F811") return Number(/line (\d+)/.exec(lint.message)?.[1]) === line(server.from);
  if (lint.from > server.to || server.from > lint.to) return false;
  return rule || words(lint.message) === words(server.message);
}

/** Both tools' problems in the text as it is now, each mistake once. */
export function merge(doc: Text, lint?: Report, server?: Report): Found[] {
  const first = lint ? moved(lint, doc) : [];
  const more = server ? moved(server, doc) : [];
  return [...first, ...more.filter((p) => !first.some((q) => same(doc, q, p)))].sort((a, b) => a.from - b.from);
}

/**
 * The edits that turn one text into another. Small, separate edits keep the
 * cursor, the selection and the folds where they were, which one replacement
 * of the whole document would not.
 */
export function editsBetween(from: string, to: string): ChangeSpec[] {
  return diff(from, to, { scanLimit: 2000, timeout: 300 }).map((c) => ({ from: c.fromA, to: c.toA, insert: to.slice(c.fromB, c.toB) }));
}
