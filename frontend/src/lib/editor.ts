// CodeMirror 6 setup: one EditorState per open file; a single EditorView is
// reused and swapped between states, which keeps memory low with many tabs.

import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { cpp } from "@codemirror/lang-cpp";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { yaml } from "@codemirror/lang-yaml";
import {
  HighlightStyle,
  StreamLanguage,
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { shell } from "@codemirror/legacy-modes/mode/shell";
import { toml } from "@codemirror/legacy-modes/mode/toml";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export type Lang =
  | "python"
  | "rust"
  | "cpp"
  | "javascript"
  | "typescript"
  | "bash"
  | "json"
  | "yaml"
  | "toml"
  | "markdown"
  | "text";

const EXT: Record<string, Lang> = {
  py: "python", pyi: "python", pyw: "python",
  rs: "rust",
  c: "cpp", h: "cpp", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", cu: "cpp", cuh: "cpp",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  sh: "bash", bash: "bash", zsh: "bash", bashrc: "bash", profile: "bash",
  json: "json", ipynb: "json", jsonc: "json", geojson: "json",
  yml: "yaml", yaml: "yaml",
  toml: "toml", lock: "toml",
  md: "markdown", markdown: "markdown",
};

export function langOf(path: string): Lang {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name === "dockerfile" || name === "makefile") return "bash";
  if (name === "cargo.lock" || name === "pyproject.toml") return "toml";
  const dot = name.lastIndexOf(".");
  return (dot >= 0 && EXT[name.slice(dot + 1)]) || (name.startsWith(".") && EXT[name.slice(1)]) || "text";
}

export const LANG_LABEL: Record<Lang, string> = {
  python: "Python", rust: "Rust", cpp: "C++", javascript: "JavaScript", typescript: "TypeScript",
  bash: "Shell", json: "JSON", yaml: "YAML", toml: "TOML", markdown: "Markdown", text: "Plain text",
};

export function language(l: Lang): Extension {
  switch (l) {
    case "python": return python();
    case "rust": return rust();
    case "cpp": return cpp();
    case "javascript": return javascript({ jsx: true });
    case "typescript": return javascript({ typescript: true, jsx: true });
    case "bash": return StreamLanguage.define(shell);
    case "json": return json();
    case "yaml": return yaml();
    case "toml": return StreamLanguage.define(toml);
    case "markdown": return markdown();
    default: return [];
  }
}

// Colors come from CSS variables so the dark/light switch needs no reconfiguration.
const highlight = HighlightStyle.define([
  { tag: [t.keyword, t.controlKeyword, t.moduleKeyword, t.operatorKeyword], color: "var(--ks-syn-keyword)" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "var(--ks-syn-string)" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "var(--ks-syn-number)" },
  { tag: [t.comment, t.lineComment, t.blockComment, t.docComment], color: "var(--ks-syn-comment)", fontStyle: "italic" },
  { tag: [t.function(t.variableName), t.function(t.propertyName)], color: "var(--ks-syn-function)" },
  { tag: [t.typeName, t.className, t.namespace], color: "var(--ks-syn-type)" },
  { tag: [t.definition(t.variableName), t.propertyName, t.attributeName], color: "var(--ks-syn-property)" },
  { tag: [t.meta, t.annotation, t.processingInstruction], color: "var(--ks-syn-meta)" },
  { tag: t.heading, fontWeight: "bold", color: "var(--ks-syn-keyword)" },
  { tag: t.link, textDecoration: "underline" },
  { tag: t.invalid, color: "var(--ks-danger)" },
]);

export const baseTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "var(--ks-editor-bg)", color: "var(--ks-fg)" },
  ".cm-scroller": { fontFamily: "var(--ks-mono)", lineHeight: "1.5" },
  ".cm-gutters": { backgroundColor: "var(--ks-editor-bg)", color: "var(--ks-fg-dim)", border: "none" },
  ".cm-activeLine": { backgroundColor: "var(--ks-active-line)" },
  ".cm-activeLineGutter": { backgroundColor: "var(--ks-active-line)" },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": { backgroundColor: "var(--ks-selection) !important" },
  ".cm-cursor": { borderLeftColor: "var(--ks-fg)" },
  ".cm-matchingBracket": { backgroundColor: "var(--ks-match)", outline: "1px solid var(--ks-border)" },
  ".cm-searchMatch": { backgroundColor: "var(--ks-search-match)" },
  ".cm-panels": { backgroundColor: "var(--ks-panel-bg)", color: "var(--ks-fg)" },
  ".cm-panel input, .cm-panel button": { fontSize: "12px" },
  ".cm-tooltip": { backgroundColor: "var(--ks-panel-bg)", border: "1px solid var(--ks-border)" },
});

export const compartments = {
  language: new Compartment(),
  readOnly: new Compartment(),
  tabSize: new Compartment(),
  wrap: new Compartment(),
  fontSize: new Compartment(),
};

export interface EditorOptions {
  tabSize: number;
  wordWrap: boolean;
  fontSize: number;
  readOnly: boolean;
}

export function fontTheme(px: number) {
  return EditorView.theme({ "&": { fontSize: `${px}px` } });
}

export function createState(doc: string, path: string, opts: EditorOptions, extra: Extension[] = []): EditorState {
  return EditorState.create({
    doc,
    extensions: [
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightSpecialChars(),
      history(),
      foldGutter(),
      drawSelection(),
      dropCursor(),
      EditorState.allowMultipleSelections.of(true),
      indentOnInput(),
      syntaxHighlighting(highlight),
      bracketMatching(),
      closeBrackets(),
      autocompletion({ activateOnTyping: false }),
      rectangularSelection(),
      crosshairCursor(),
      highlightActiveLine(),
      highlightSelectionMatches(),
      keymap.of([
        ...closeBracketsKeymap,
        ...defaultKeymap,
        ...searchKeymap,
        ...historyKeymap,
        ...foldKeymap,
        ...completionKeymap,
        indentWithTab,
      ]),
      baseTheme,
      compartments.language.of(language(langOf(path))),
      compartments.readOnly.of([EditorState.readOnly.of(opts.readOnly), EditorView.editable.of(!opts.readOnly)]),
      compartments.tabSize.of([EditorState.tabSize.of(opts.tabSize), indentUnit.of(" ".repeat(opts.tabSize))]),
      compartments.wrap.of(opts.wordWrap ? EditorView.lineWrapping : []),
      compartments.fontSize.of(fontTheme(opts.fontSize)),
      ...extra,
    ],
  });
}

/** Read-only editor extensions used for diff panes. */
export function readOnlyExtensions(path: string, fontSize: number): Extension[] {
  return [
    lineNumbers(),
    syntaxHighlighting(highlight),
    baseTheme,
    language(langOf(path)),
    fontTheme(fontSize),
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
  ];
}
