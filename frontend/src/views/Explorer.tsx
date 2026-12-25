// File explorer: lazily loaded, paginated directories rendered as a
// virtualized list (only visible rows are in the DOM).

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import { Icon, IconButton, PanelHeader } from "../components/common";
import { download, newBuffer, openFile, unwatchDir, uploadFiles, watchDir } from "../lib/files";
import { basename, confirm, dirname, fmtBytes, joinPath, prompt, roots, rpc, showError, toast, useStore, withConfirm } from "../lib/store";
import { createTerminal } from "../lib/terminals";

interface Entry {
  name: string;
  kind: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: number;
  link?: { target: string; kind: string };
}

interface Dir {
  entries: Entry[];
  total: number;
  loading: boolean;
  error?: string;
  /** Where the runtime found the folder: another path when a link leads to it. */
  real?: string;
}

interface TreeState {
  dirs: Record<string, Dir>;
  open: Record<string, boolean>;
  selected: string | null;
}

const useTree = create<TreeState>(() => ({ dirs: {}, open: {}, selected: null }));
const PAGE = 500;
const ROW = 22;

const k = (root: string, path: string) => `${root}:${path}`;

async function loadDir(root: string, path: string, more = false) {
  const key = k(root, path);
  const cur = useTree.getState().dirs[key];
  const offset = more && cur ? cur.entries.length : 0;
  useTree.setState((s) => ({ dirs: { ...s.dirs, [key]: { entries: cur?.entries ?? [], total: cur?.total ?? 0, loading: true, real: cur?.real } } }));
  try {
    const r = await rpc().call("fs.list", { root, path, offset, limit: PAGE });
    useTree.setState((s) => ({
      dirs: { ...s.dirs, [key]: { entries: more ? [...(cur?.entries ?? []), ...r.entries] : r.entries, total: r.total, loading: false, real: r.path } },
    }));
  } catch (e: any) {
    useTree.setState((s) => ({ dirs: { ...s.dirs, [key]: { entries: [], total: 0, loading: false, error: e?.message ?? String(e) } } }));
  }
}

export function refreshDir(root: string, path: string) {
  if (useTree.getState().dirs[k(root, path)]) void loadDir(root, path);
}

/** fs.changed: reload any loaded directory that changed. */
export function onTreeChanged(changes: { root: string; path: string }[]) {
  const changed = new Set<string>();
  for (const c of changes) for (const p of [c.path, dirname(c.path)]) changed.add(k(c.root, p));
  for (const [key, dir] of Object.entries(useTree.getState().dirs)) {
    const i = key.indexOf(":");
    const root = key.slice(0, i);
    // Changes are reported where the folder is, not where a link shows it.
    if (changed.has(key) || (dir.real !== undefined && changed.has(k(root, dir.real)))) void loadDir(root, key.slice(i + 1));
  }
}

function toggle(root: string, path: string) {
  const key = k(root, path);
  const open = !useTree.getState().open[key];
  useTree.setState((s) => ({ open: { ...s.open, [key]: open } }));
  if (open) {
    if (!useTree.getState().dirs[key]) void loadDir(root, path);
    watchDir(root, path);
  } else unwatchDir(root, path);
}

/** Show a folder in the tree: expand it and the folders above it, and select it. */
export function revealDir(root: string, path: string) {
  const parts = path.split("/").filter(Boolean);
  for (let i = 0; i <= parts.length; i++) {
    const p = parts.slice(0, i).join("/");
    // A folder that is already open may have been listed before `path` existed.
    if (useTree.getState().open[k(root, p)]) void loadDir(root, p);
    else toggle(root, p);
  }
  useTree.setState({ selected: k(root, parts.join("/")) });
}

interface Row {
  key: string;
  root: string;
  path: string;
  depth: number;
  entry?: Entry;
  rootLabel?: string;
  writable: boolean;
  more?: { remaining: number };
  status?: string;
}

function sortEntries(a: Entry, b: Entry) {
  const ad = a.kind === "dir" || a.link?.kind === "dir";
  const bd = b.kind === "dir" || b.link?.kind === "dir";
  if (ad !== bd) return ad ? -1 : 1;
  return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
}

function isDir(e: Entry) {
  return e.kind === "dir" || e.link?.kind === "dir";
}

export function Explorer() {
  const tree = useTree();
  const rs = useStore((s) => s.info?.welcome?.roots) as any[] | undefined;
  const conn = useStore((s) => s.conn);
  const [showHidden, setShowHidden] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState({ top: 0, height: 400 });
  const [dragOver, setDragOver] = useState<string | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<{ root: string; path: string } | null>(null);

  // Open writable roots on first connect.
  useEffect(() => {
    if (conn !== "connected" || !rs) return;
    for (const r of rs) {
      const key = k(r.id, "");
      if (useTree.getState().open[key] === undefined && r.writable) toggle(r.id, "");
      else if (useTree.getState().open[key]) void loadDir(r.id, "");
    }
  }, [conn, rs]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    const walk = (root: string, path: string, depth: number, writable: boolean) => {
      const d = tree.dirs[k(root, path)];
      if (!d) return;
      const entries = d.entries.filter((e) => showHidden || !e.name.startsWith(".")).slice().sort(sortEntries);
      for (const e of entries) {
        const p = joinPath(path, e.name);
        out.push({ key: k(root, p), root, path: p, depth, entry: e, writable });
        if (isDir(e) && tree.open[k(root, p)]) walk(root, p, depth + 1, writable);
      }
      if (d.entries.length < d.total) out.push({ key: `${k(root, path)}#more`, root, path, depth, writable, more: { remaining: d.total - d.entries.length } });
      if (d.loading && !d.entries.length) out.push({ key: `${k(root, path)}#loading`, root, path, depth, writable, status: "Loading…" });
      if (d.error) out.push({ key: `${k(root, path)}#err`, root, path, depth, writable, status: d.error });
    };
    for (const r of rs ?? []) {
      out.push({ key: k(r.id, ""), root: r.id, path: "", depth: 0, rootLabel: r.label, writable: r.writable });
      if (tree.open[k(r.id, "")]) walk(r.id, "", 1, r.writable);
    }
    return out;
  }, [tree, rs, showHidden]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setScroll({ top: el.scrollTop, height: el.clientHeight }));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const first = Math.max(0, Math.floor(scroll.top / ROW) - 10);
  const last = Math.min(rows.length, Math.ceil((scroll.top + scroll.height) / ROW) + 10);

  const selected = tree.selected;
  const select = (key: string) => useTree.setState({ selected: key });

  const targetDir = useCallback((): { root: string; path: string; writable: boolean } | null => {
    const row = rows.find((r) => r.key === selected);
    if (row) {
      if (row.rootLabel) return { root: row.root, path: "", writable: row.writable };
      if (row.entry && isDir(row.entry)) return { root: row.root, path: row.path, writable: row.writable };
      return { root: row.root, path: dirname(row.path), writable: row.writable };
    }
    const r = (rs ?? []).find((x) => x.writable);
    return r ? { root: r.id, path: "", writable: true } : null;
  }, [rows, selected, rs]);

  const create = async (dir: boolean) => {
    const t = targetDir();
    if (!t?.writable) return toast("Select a folder in a writable location first.", "error");
    const name = await prompt(dir ? "New folder" : "New file", "", dir ? "folder name" : "file name (e.g. train.py)");
    if (!name) return;
    const path = joinPath(t.path, name.replace(/^\/+/, ""));
    try {
      await rpc().call("fs.create", { root: t.root, path, dir });
      refreshDir(t.root, t.path);
      if (!dir) {
        void openFile(t.root, path);
      }
    } catch (e) {
      showError(e, "Create failed");
    }
  };

  const rename = async (row: Row) => {
    const to = await prompt("Rename or move", row.path, "new path inside the same location");
    if (!to || to === row.path) return;
    try {
      await withConfirm("fs.move", { root: row.root, path: row.path, to_path: to }, "Replace existing item?", `${to} already exists and will be replaced.`);
      refreshDir(row.root, dirname(row.path));
      refreshDir(row.root, dirname(to));
    } catch (e) {
      showError(e, "Rename failed");
    }
  };

  const copy = async (row: Row) => {
    const writable = (rs ?? []).filter((r) => r.writable);
    const dest = writable.find((r) => r.id === row.root) ?? writable[0];
    if (!dest) return toast("There is no writable location to copy into.", "error");
    const to = await prompt(`Copy to (in ${dest.label})`, row.root === dest.id ? `${row.path}-copy` : basename(row.path));
    if (!to) return;
    try {
      await rpc().call("fs.copy", { root: row.root, path: row.path, to_root: dest.id, to_path: to }, undefined, 600_000);
      refreshDir(dest.id, dirname(to));
      toast(`Copied to ${to}`, "success");
    } catch (e) {
      showError(e, "Copy failed");
    }
  };

  const remove = async (row: Row) => {
    const ok = await confirm(`Delete ${basename(row.path)}?`, row.entry && isDir(row.entry) ? "The folder and everything in it will be deleted. This cannot be undone." : "This cannot be undone.", { danger: true, confirmLabel: "Delete" });
    if (!ok) return;
    try {
      await rpc().call("fs.delete", { root: row.root, path: row.path, confirm: true }, undefined, 600_000);
      refreshDir(row.root, dirname(row.path));
    } catch (e) {
      showError(e, "Delete failed");
    }
  };

  const upload = (root: string, path: string) => {
    uploadTarget.current = { root, path };
    fileInput.current?.click();
  };

  const onDrop = async (e: React.DragEvent, row: Row) => {
    e.preventDefault();
    setDragOver(null);
    if (!row.writable || !e.dataTransfer.files.length) return;
    const dir = row.rootLabel ? "" : row.entry && isDir(row.entry) ? row.path : dirname(row.path);
    await uploadFiles(row.root, dir, e.dataTransfer.files);
    refreshDir(row.root, dir);
  };

  const onKey = (e: React.KeyboardEvent) => {
    const i = rows.findIndex((r) => r.key === selected);
    const row = rows[i];
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const n = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      if (n) {
        select(n.key);
        const el = scroller.current!;
        const idx = rows.indexOf(n);
        if (idx * ROW < el.scrollTop) el.scrollTop = idx * ROW;
        else if ((idx + 1) * ROW > el.scrollTop + el.clientHeight) el.scrollTop = (idx + 1) * ROW - el.clientHeight;
      }
    } else if (row && (e.key === "Enter" || e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      if (row.rootLabel || (row.entry && isDir(row.entry))) {
        const open = !!tree.open[row.key];
        if (e.key === "Enter" || (e.key === "ArrowRight" && !open) || (e.key === "ArrowLeft" && open)) toggle(row.root, row.path);
      } else if (e.key === "Enter" && row.entry) void openFile(row.root, row.path);
    } else if (row && e.key === "Delete" && row.writable && row.entry) void remove(row);
    else if (row && e.key === "F2" && row.writable && row.entry) void rename(row);
    else return;
    e.preventDefault();
  };

  return (
    <div className="ks-explorer">
      <PanelHeader title="Explorer">
        <IconButton icon="newFile" label="New file" onClick={() => create(false)} />
        <IconButton icon="newFolder" label="New folder" onClick={() => create(true)} />
        <IconButton icon="upload" label="Upload files" onClick={() => { const t = targetDir(); if (t?.writable) upload(t.root, t.path); else toast("Select a writable folder first.", "error"); }} />
        <IconButton icon="refresh" label="Refresh" onClick={() => Object.keys(tree.dirs).forEach((key) => { const i = key.indexOf(":"); void loadDir(key.slice(0, i), key.slice(i + 1)); })} />
        <IconButton icon="more" label={showHidden ? "Hide hidden files" : "Show hidden files"} active={showHidden} onClick={() => setShowHidden(!showHidden)} />
      </PanelHeader>
      <input ref={fileInput} type="file" multiple hidden onChange={async (e) => {
        const t = uploadTarget.current;
        if (t && e.target.files?.length) {
          await uploadFiles(t.root, t.path, e.target.files);
          refreshDir(t.root, t.path);
        }
        e.target.value = "";
      }} />
      {!roots().length ? <div className="ks-empty">Connecting…</div> : null}
      <div className="ks-tree" ref={scroller} role="tree" aria-label="Files" tabIndex={0} onKeyDown={onKey}
        onScroll={(e) => setScroll({ top: e.currentTarget.scrollTop, height: e.currentTarget.clientHeight })}>
        <div style={{ height: rows.length * ROW, position: "relative" }}>
          {rows.slice(first, last).map((row, i) => {
            const top = (first + i) * ROW;
            const pad = 6 + row.depth * 12;
            if (row.more) {
              return (
                <div key={row.key} className="ks-tree-row ks-tree-more" style={{ top, paddingLeft: pad + 16 }}>
                  <button className="ks-link" onClick={() => loadDir(row.root, row.path, true)}>Show {Math.min(PAGE, row.more.remaining)} more ({row.more.remaining} remaining)</button>
                </div>
              );
            }
            if (row.status) return <div key={row.key} className="ks-tree-row ks-dim" style={{ top, paddingLeft: pad + 16 }}>{row.status}</div>;
            const dir = row.rootLabel != null || (row.entry && isDir(row.entry));
            const open = !!tree.open[row.key];
            const label = row.rootLabel ?? row.entry!.name;
            return (
              <div key={row.key} role="treeitem" aria-selected={selected === row.key} aria-expanded={dir ? open : undefined} aria-level={row.depth + 1}
                className={`ks-tree-row${selected === row.key ? " selected" : ""}${row.rootLabel ? " root" : ""}${dragOver === row.key ? " drop" : ""}`}
                style={{ top, paddingLeft: pad }}
                title={row.entry ? `${row.path}${row.entry.kind === "file" ? ` · ${fmtBytes(row.entry.size)}` : ""}${row.entry.link ? ` → ${row.entry.link.target}` : ""}` : `${label}${row.writable ? "" : " (read-only)"}`}
                onClick={() => {
                  select(row.key);
                  if (dir) toggle(row.root, row.path);
                  else void openFile(row.root, row.path);
                }}
                onDragOver={(e) => { if (row.writable) { e.preventDefault(); setDragOver(row.key); } }}
                onDragLeave={() => setDragOver(null)}
                onDrop={(e) => onDrop(e, row)}>
                <span className="ks-tree-twisty">{dir ? <Icon name={open ? "chevronDown" : "chevronRight"} size={12} /> : null}</span>
                <Icon name={dir ? (open ? "folderOpen" : "folder") : "file"} size={14} />
                <span className="ks-tree-name">{label}</span>
                {row.rootLabel && !row.writable ? <span className="ks-badge">read-only</span> : null}
                {row.entry?.link ? <span className="ks-badge">link</span> : null}
                <span className="ks-tree-actions" onClick={(e) => e.stopPropagation()}>
                  {dir ? <IconButton icon="terminal" label="Open terminal here" onClick={() => createTerminal({ cwd: { root: row.root, path: row.path } })} /> : null}
                  {dir && row.writable ? <IconButton icon="upload" label="Upload here" onClick={() => upload(row.root, row.path)} /> : null}
                  {!dir ? <IconButton icon="download" label="Download" onClick={() => download(row.root, row.path)} /> : null}
                  {row.entry ? <IconButton icon="copy" label="Copy" onClick={() => copy(row)} /> : null}
                  {row.entry && row.writable ? <IconButton icon="more" label="Rename or move" onClick={() => rename(row)} /> : null}
                  {row.entry && row.writable ? <IconButton icon="trash" label="Delete" danger onClick={() => remove(row)} /> : null}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

/** Create a new untitled file in the primary root and open it. */
export async function newUntitled() {
  const r = roots().find((x) => x.writable);
  if (!r) return;
  const name = await prompt("New file", "untitled.py", "file name");
  if (!name) return;
  newBuffer(r.id, name);
}
