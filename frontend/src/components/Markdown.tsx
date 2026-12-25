import { marked } from "marked";
import { useMemo } from "react";
import { safeHtml } from "../lib/html";

/** Markdown from a file, rendered as untrusted content. */
export function Markdown({ text }: { text: string }) {
  const html = useMemo(() => safeHtml(marked.parse(text.slice(0, 2_000_000), { async: false, gfm: true }) as string), [text]);
  return <div className="ks-markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
