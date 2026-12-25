// A read-only view of a saved notebook: Markdown, code and the outputs
// stored in the file. Nothing runs; the notebook's own page does that.

import { useMemo, type ReactNode } from "react";
import { ErrorBox, IconButton, Spinner, useAsync } from "../components/common";
import { Markdown } from "../components/Markdown";
import { highlightCode, type Lang } from "../lib/editor";
import { openFile, readAll } from "../lib/files";
import { parseNotebook, type Cell, type Output } from "../lib/notebook";

/** Larger notebooks are opened as text or in Jupyter. */
const MAX_FILE = 64 * 1024 * 1024;

function Code({ text, lang }: { text: string; lang: Lang }) {
  const parts = useMemo(() => {
    const out: ReactNode[] = [];
    // Colouring is for reading code; a very long cell is shown plain.
    if (text.length > 200_000) return [text];
    highlightCode(text, lang, (piece, cls) => out.push(cls ? <span key={out.length} className={cls}>{piece}</span> : piece), () => out.push("\n"));
    return out;
  }, [text, lang]);
  return <pre className="ks-nb-code">{parts}</pre>;
}

function OutputView({ o }: { o: Output }) {
  switch (o.kind) {
    case "text": return <pre className={`ks-nb-text ${o.role}`}>{o.text}</pre>;
    case "image": return <img className="ks-nb-image" src={o.src} width={o.width} height={o.height} alt="Output image" />;
    case "html": return <div className="ks-nb-html" dangerouslySetInnerHTML={{ __html: o.html }} />;
    case "markdown": return <Markdown text={o.text} />;
    case "note": return <p className="ks-nb-note">{o.text}</p>;
  }
}

function CellView({ cell, lang }: { cell: Cell; lang: Lang }) {
  if (cell.kind === "markdown") return <div className="ks-nb-cell markdown"><Markdown text={cell.source} /></div>;
  if (cell.kind === "raw") return <div className="ks-nb-cell raw"><pre className="ks-nb-text">{cell.source}</pre></div>;
  return (
    <div className="ks-nb-cell code">
      <span className="ks-nb-prompt" aria-hidden="true">[{cell.count ?? " "}]:</span>
      <div className="ks-nb-body">
        <Code text={cell.source} lang={lang} />
        {cell.outputs.map((o, i) => <OutputView key={i} o={o} />)}
      </div>
    </div>
  );
}

export function NotebookView({ root, path }: { root: string; path: string }) {
  const { data, error, loading, reload } = useAsync(async () => parseNotebook(new TextDecoder().decode(await readAll(root, path, MAX_FILE))), [root, path]);
  const asText = <button className="ks-btn small" onClick={() => openFile(root, path, { as: "file" })} title="Edit the notebook's JSON">Open as text</button>;
  if (loading) return <div className="ks-center"><Spinner label="Reading notebook" /></div>;
  if (error || !data) {
    return (
      <div className="ks-notebook">
        <div className="ks-editor-toolbar"><span className="ks-breadcrumb">{path}</span><span className="ks-spacer" />{asText}</div>
        <ErrorBox error={error} onRetry={reload} />
      </div>
    );
  }
  const n = data.cells.length + data.more;
  return (
    <div className="ks-notebook">
      <div className="ks-editor-toolbar">
        <span className="ks-breadcrumb" title={`${root}:${path}`}>{path}</span>
        <span className="ks-spacer" />
        <span className="ks-dim">Read-only: saved outputs, nothing runs · {n} {n === 1 ? "cell" : "cells"}{data.kernel ? ` · ${data.kernel}` : ""}</span>
        <IconButton icon="refresh" label="Read the file again" onClick={reload} />
        {asText}
      </div>
      <div className="ks-scroll">
        <div className="ks-nb-cells">
          {data.cells.length ? data.cells.map((c, i) => <CellView key={i} cell={c} lang={data.lang} />) : <p className="ks-nb-note">This notebook has no cells.</p>}
          {data.more ? <p className="ks-nb-note">{data.more.toLocaleString("en-US")} more cells are not shown. Open the notebook in Jupyter to see all of it.</p> : null}
        </div>
      </div>
    </div>
  );
}
