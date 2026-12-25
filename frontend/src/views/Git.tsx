// Git panel. Remote operations (clone, fetch, pull, push) always ask first
// and run in a visible terminal so the user sees git's own prompts and
// output; nothing is ever pushed automatically.

import { useEffect, useRef, useState } from "react";
import { Empty, ErrorBox, FeatureGate, Icon, IconButton, PanelHeader, Section, Spinner } from "../components/common";
import { registerCommands } from "../lib/commands";
import { openDiff, openFile } from "../lib/files";
import { confirm, feature, joinPath, primaryRoot, prompt, roots, rpc, set, showError, toast, useStore, withConfirm } from "../lib/store";
import { adoptTerminal, createTerminal, onTerminalExit } from "../lib/terminals";
import { RpcError } from "../lib/transport";
import { revealDir } from "./Explorer";

interface Repo {
  root: string;
  path: string;
}

/** `owner/name` is a repository on GitHub; anything else is a URL for git. */
export function repoUrl(text: string): string {
  const t = text.trim();
  return /^[\w.-]+\/[\w.-]+$/.test(t) ? `https://github.com/${t}` : t;
}

/** The folder a URL is cloned into, as the runtime names it. */
export function repoFolder(url: string): string {
  return url.replace(/\/+$/, "").replace(/(\.git)+$/, "").split(/[/:]/).pop() || "repo";
}

/** Ask, then clone in a visible terminal. Null when the user declined. */
async function clone(root: string, path: string, url: string, name: string): Promise<any | null> {
  const r = await withConfirm("git.clone", { root, path, url, name }, "Clone repository?",
    `Downloads ${url} into ${name}. It runs in a terminal; private repositories prompt there for credentials.`, { danger: false, confirmLabel: "Clone" });
  if (r) adoptTerminal(r.terminal);
  return r;
}

// KERNELSTUDIO_PYTHON is the notebook kernel's interpreter. An environment
// made by uv has no pip of its own; uv installs into it instead.
const INSTALL_REQUIREMENTS = `py="\${KERNELSTUDIO_PYTHON:-python3}"
if "$py" -m pip --version >/dev/null 2>&1; then
  "$py" -m pip install -r requirements.txt
elif command -v uv >/dev/null 2>&1; then
  uv pip install --python "$py" -r requirements.txt
else
  echo "$py has no pip. Add it with: $py -m ensurepip"
  exit 1
fi
`;

/** Show a repository's folder; for a new clone also its README and an offer to install its requirements. */
async function showRepository(root: string, path: string, cloned: boolean) {
  set({ activity: "files", sidebarOpen: true });
  revealDir(root, path);
  if (!cloned) return;
  try {
    // Directories sort first, so even a root README can be several pages in.
    let readme: string | undefined;
    let requirements = false;
    const limit = 500;
    for (let offset = 0; ; offset += limit) {
      const page = await rpc().call("fs.list", { root, path, offset, limit });
      for (const entry of page.entries) {
        if (entry.kind !== "file") continue;
        if (!readme && /^readme(\.(md|rst|txt))?$/i.test(entry.name)) readme = entry.name;
        if (entry.name === "requirements.txt") requirements = true;
      }
      if ((readme && requirements) || offset + limit >= page.total || !page.entries.length) break;
    }
    if (readme) await openFile(root, joinPath(path, readme));
    if (!requirements || !feature("terminal").enabled) return;
    const install = await confirm("Install the repository's requirements?",
      `Runs "pip install -r requirements.txt" from ${path} in a terminal, with the notebook's Python. Installing a package runs code from it.`, { confirmLabel: "Install" });
    if (install) await createTerminal({ kind: "snippet", lang: "sh", name: `pip install: ${path}`, cwd: { root, path }, code: INSTALL_REQUIREMENTS });
  } catch (e) {
    showError(e, "Cannot open the repository");
  }
}

/**
 * Clone a repository into the workspace and open it. `source` is `owner/name`
 * or a URL; without it the user is asked. A folder of that name that already
 * exists is shown as it is (`quiet`: without saying so).
 */
export async function openRepository(source?: string, quiet = false) {
  const unavailable = [feature("git"), feature("terminal")].find((f) => !f.enabled);
  if (unavailable) {
    toast(unavailable.reason || "Opening a repository requires Git and a terminal.");
    return;
  }
  const text = source ?? (await prompt("Open a GitHub repository", "", "owner/name, or a Git URL", "It is cloned into your workspace after you confirm."));
  if (!text?.trim()) return;
  const url = repoUrl(text);
  const root = primaryRoot();
  const name = repoFolder(url);
  try {
    const r = await clone(root, "", url, name);
    if (r) onTerminalExit(r.terminal.id, (code) => { if (code === 0) void showRepository(root, name, true); });
  } catch (e) {
    if (e instanceof RpcError && e.code === "already_exists") {
      if (!quiet) toast(`${name} already exists in the workspace.`);
      void showRepository(root, name, false);
    } else showError(e, "Cannot open the repository");
  }
}

registerCommands([{ id: "git.openRepository", title: "Open a GitHub repository…", run: () => openRepository() }]);

function relTo(rootPath: string, toplevel: string): string | null {
  if (toplevel === rootPath) return "";
  if (toplevel.startsWith(rootPath + "/")) return toplevel.slice(rootPath.length + 1);
  return null;
}

export function GitPanel() {
  return <FeatureGate name="git"><GitInner /></FeatureGate>;
}

function GitInner() {
  const rs = useStore((s) => s.info?.welcome?.roots) as any[] | undefined;
  const writable = (rs ?? []).filter((r) => r.writable);
  const [repo, setRepo] = useState<Repo | null>(null);
  const [status, setStatus] = useState<any>(null);
  const [branches, setBranches] = useState<any[]>([]);
  const [log, setLog] = useState<any[]>([]);
  const [worktrees, setWorktrees] = useState<any[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    if (!repo && writable[0]) setRepo({ root: writable[0].id, path: "" });
  }, [repo, writable]);

  // refresh() always works on the current folder (a ref, not a captured
  // render's state), and a newer refresh supersedes older ones still in
  // flight, so a slow answer for a previous folder never overwrites the view.
  const repoRef = useRef(repo);
  repoRef.current = repo;
  const generation = useRef(0);
  const refresh = async () => {
    const r = repoRef.current;
    if (!r) return;
    const mine = ++generation.current;
    const current = () => mine === generation.current;
    setError(null);
    try {
      const st = await rpc().call("git.status", r);
      if (!current()) return;
      if (st.repo) {
        const [b, l, w] = await Promise.all([rpc().call("git.branches", r), rpc().call("git.log", { ...r, limit: 30 }), rpc().call("git.worktree_list", r)]);
        if (!current()) return;
        setBranches(b.branches);
        setLog(l.commits);
        setWorktrees(w.worktrees);
        set({ branch: st.branch?.head ?? null });
      } else set({ branch: null });
      setStatus(st);
    } catch (e) {
      if (current()) setError(e);
    }
  };

  useEffect(() => {
    // Debounced: typing a folder name does not run git on every keystroke.
    const t = setTimeout(() => void refresh(), status ? 250 : 0);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repo?.root, repo?.path]);

  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const off = rpc().on("fs.changed", () => {
      clearTimeout(t);
      t = setTimeout(() => void refresh(), 800);
    });
    return () => {
      off();
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (fn: () => Promise<unknown>, what: string) => {
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      showError(e, what);
    } finally {
      setBusy(false);
      void refresh();
    }
  };

  if (!repo) return <Empty>No writable location to use for Git.</Empty>;
  const rootInfo = (rs ?? []).find((r) => r.id === repo.root);
  const pathOf = (p: string) => {
    const base = status?.toplevel ? relTo(rootInfo?.path ?? "", status.toplevel) : null;
    return base == null ? null : base ? `${base}/${p}` : p;
  };

  const showDiff = async (f: any, staged: boolean) => {
    try {
      const left = await rpc().call("git.show", { ...repo, rev: staged ? "HEAD" : ":0", file: f.path });
      let right: string;
      if (staged) right = (await rpc().call("git.show", { ...repo, rev: ":0", file: f.path })).content ?? "";
      else {
        const wp = pathOf(f.path);
        if (wp == null) return toast("This repository's files are outside the workspace view.", "error");
        const r = await rpc().request("fs.read", { root: repo.root, path: wp });
        right = new TextDecoder().decode(r.att ?? new Uint8Array());
      }
      let base = left.exists ? left.content : "";
      if (!staged && !left.exists) {
        const head = await rpc().call("git.show", { ...repo, rev: "HEAD", file: f.path });
        base = head.exists ? head.content : "";
      }
      openDiff(`git:${staged ? "s" : "w"}:${repo.root}:${f.path}`, `${f.path.split("/").pop()} (${staged ? "staged" : "working tree"})`, f.path, base, right,
        staged ? "HEAD" : "Index", staged ? "Staged" : "Working tree");
    } catch (e) {
      showError(e, "Diff failed");
    }
  };

  const files: any[] = status?.files ?? [];
  const staged = files.filter((f) => f.index !== "." && f.index !== "?" && !f.conflict);
  const changed = files.filter((f) => f.worktree !== "." || f.untracked || f.conflict);
  const local = branches.filter((b) => !b.remote);

  const remote = (op: "pull" | "push" | "fetch") => act(async () => {
    const r = await withConfirm(`git.${op}`, repo, `Run git ${op}?`,
      op === "push" ? `This uploads commits on ${status?.branch?.head ?? "the current branch"} to the remote. It runs in a terminal so you can see git's output and answer any sign-in prompt.`
        : `This contacts the remote. It runs in a terminal so you can see git's output.`, { danger: op === "push", confirmLabel: `git ${op}` });
    if (r) adoptTerminal(r.terminal);
  }, `git ${op} failed`);

  return (
    <div className="ks-git">
      <PanelHeader title="Source control">
        <IconButton icon="refresh" label="Refresh" onClick={refresh} />
        <IconButton icon="download" label="Clone a repository" onClick={() => act(async () => {
          const url = await prompt("Clone repository", "", "https://github.com/owner/repo.git");
          if (!url) return;
          const name = await prompt("Folder name", url.replace(/\.git$/, "").split(/[/:]/).pop() ?? "repo");
          if (!name) return;
          await clone(repo.root, repo.path, url, name);
        }, "Clone failed")} />
      </PanelHeader>
      <div className="ks-form-row">
        <label>Folder
          <select value={repo.root} onChange={(e) => setRepo({ root: e.target.value, path: "" })}>
            {writable.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
          </select>
        </label>
        <input aria-label="Repository folder" value={repo.path} placeholder="(top folder)" onChange={(e) => setRepo({ ...repo, path: e.target.value })} onBlur={refresh} />
      </div>
      {error ? <ErrorBox error={error} onRetry={refresh} /> : !status ? <Spinner /> : !status.repo ? (
        <Empty>
          <p>This folder is not a Git repository.</p>
          <button className="ks-btn" onClick={() => act(() => rpc().call("git.init", repo), "git init failed")}>Initialize repository</button>
        </Empty>
      ) : (
        <div className="ks-scroll">
          <div className="ks-git-branch">
            <Icon name="branch" /> <strong>{status.branch?.head ?? "(no branch)"}</strong>
            {status.branch?.upstream ? <span className="ks-dim"> → {status.branch.upstream} ↑{status.branch.ahead ?? 0} ↓{status.branch.behind ?? 0}</span> : <span className="ks-dim"> (no upstream)</span>}
            <span className="ks-spacer" />
            <button className="ks-btn small" disabled={busy} onClick={() => remote("fetch")}>Fetch</button>
            <button className="ks-btn small" disabled={busy} onClick={() => remote("pull")}>Pull</button>
            <button className="ks-btn small" disabled={busy} onClick={() => remote("push")}>Push…</button>
          </div>
          <div className="ks-commit">
            <textarea aria-label="Commit message" placeholder="Commit message" value={message} onChange={(e) => setMessage(e.target.value)} rows={3}
              onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) (e.currentTarget.nextSibling as HTMLButtonElement)?.click(); }} />
            <button className="ks-btn primary" disabled={busy || !message.trim() || !staged.length} onClick={() => act(async () => {
              try {
                await rpc().call("git.commit", { ...repo, message });
              } catch (e: any) {
                if (/identity|user\.email|Please tell me who you are/i.test(e?.message ?? "")) {
                  const name = await prompt("Git author name", "", "Your Name");
                  const email = name ? await prompt("Git author email", "", "you@example.com") : null;
                  if (!name || !email) throw e;
                  await rpc().call("git.set_identity", { ...repo, name, email });
                  await rpc().call("git.commit", { ...repo, message });
                } else throw e;
              }
              setMessage("");
              toast("Committed", "success");
            }, "Commit failed")}>Commit {staged.length ? `(${staged.length})` : ""}</button>
          </div>
          {status.truncated ? <div className="ks-info-bar">Showing the first 5000 changed files.</div> : null}
          <Section title={`Staged (${staged.length})`} actions={staged.length ? <IconButton icon="close" label="Unstage all" onClick={() => act(() => rpc().call("git.unstage", { ...repo, paths: staged.map((f) => f.path) }), "Unstage failed")} /> : null}>
            {staged.map((f) => (
              <FileRow key={`s:${f.path}`} f={f} code={f.index} onOpen={() => showDiff(f, true)}>
                <IconButton icon="close" label="Unstage" onClick={() => act(() => rpc().call("git.unstage", { ...repo, paths: [f.path] }), "Unstage failed")} />
              </FileRow>
            ))}
          </Section>
          <Section title={`Changes (${changed.length})`} actions={changed.length ? <IconButton icon="plus" label="Stage all" onClick={() => act(() => rpc().call("git.stage", { ...repo, paths: changed.map((f) => f.path) }), "Stage failed")} /> : null}>
            {changed.map((f) => (
              <FileRow key={`w:${f.path}`} f={f} code={f.untracked ? "U" : f.conflict ? "!" : f.worktree} onOpen={() => (f.untracked ? (pathOf(f.path) != null && openFile(repo.root, pathOf(f.path)!)) : showDiff(f, false))}>
                {pathOf(f.path) != null ? <IconButton icon="file" label="Open file" onClick={() => openFile(repo.root, pathOf(f.path)!)} /> : null}
                {!f.untracked ? <IconButton icon="refresh" label="Discard changes" danger onClick={() => act(async () => {
                  await withConfirm("git.discard", { ...repo, paths: [f.path] }, `Discard changes to ${f.path}?`, "Your uncommitted edits to this file will be lost.", { confirmLabel: "Discard" });
                }, "Discard failed")} /> : null}
                <IconButton icon="plus" label="Stage" onClick={() => act(() => rpc().call("git.stage", { ...repo, paths: [f.path] }), "Stage failed")} />
              </FileRow>
            ))}
          </Section>
          <Section title="Branches" actions={<IconButton icon="plus" label="New branch" onClick={() => act(async () => {
            const b = await prompt("New branch", "", "feature/my-change");
            if (b) await rpc().call("git.create_branch", { ...repo, branch: b });
          }, "Create branch failed")} />}>
            {local.map((b) => (
              <div key={b.name} className="ks-list-row">
                <span className={b.current ? "ks-strong" : ""}>{b.current ? "● " : ""}{b.name}</span>
                <span className="ks-dim ks-ellipsis">{b.subject}</span>
                {!b.current ? <button className="ks-btn small" onClick={() => act(() => rpc().call("git.switch", { ...repo, branch: b.name }), "Switch failed")}>Switch</button> : null}
              </div>
            ))}
          </Section>
          <Section title={`Worktrees (${worktrees.length})`} defaultOpen={worktrees.length > 1}
            actions={<IconButton icon="plus" label="New worktree for a branch" onClick={() => act(async () => {
              const b = await prompt("New worktree", "", "branch name (created if missing)");
              if (b) {
                const r = await rpc().call("git.worktree_add", { ...repo, branch: b });
                toast(`Worktree created at ${r.path ?? b}`, "success");
              }
            }, "Worktree failed")} />}>
            <p className="ks-dim">Worktrees let several agents work on separate branches in separate folders. Changes are never merged automatically.</p>
            {worktrees.map((w) => (
              <div key={w.path} className="ks-list-row">
                <span className="ks-ellipsis" title={w.path}>{w.branch ?? w.head?.slice(0, 8)}</span>
                <span className="ks-dim ks-ellipsis">{w.path}</span>
                {w.path !== status.toplevel && relTo(rootInfo?.path ?? "", w.path) != null ? <IconButton icon="trash" label="Remove worktree" danger onClick={() => act(async () => {
                  const ok = await confirm("Remove worktree?", `${w.path} will be deleted. Commit or push its work first; uncommitted changes there are lost.`, { danger: true, confirmLabel: "Remove" });
                  if (ok) await rpc().call("git.worktree_remove", { ...repo, file: relTo(rootInfo?.path ?? "", w.path), confirm: true });
                }, "Remove worktree failed")} /> : null}
              </div>
            ))}
          </Section>
          <Section title="History" defaultOpen={false}>
            {log.map((c) => (
              <div key={c.hash} className="ks-list-row" title={`${c.hash}\n${c.author} <${c.email}>`}>
                <code>{c.short}</code><span className="ks-ellipsis">{c.subject}</span>
                <span className="ks-dim">{c.time ? new Date(c.time * 1000).toLocaleDateString() : ""}</span>
              </div>
            ))}
          </Section>
        </div>
      )}
    </div>
  );
}

function FileRow({ f, code, onOpen, children }: { f: any; code: string; onOpen: () => void; children: React.ReactNode }) {
  return (
    <div className="ks-list-row ks-git-file">
      <button className="ks-link ks-ellipsis" onClick={onOpen} title={f.orig_path ? `${f.orig_path} → ${f.path}` : f.path}>{f.path}</button>
      <span className="ks-row-actions">{children}</span>
      <span className={`ks-git-code c-${code}`} aria-label={`status ${code}`}>{code}</span>
    </div>
  );
}

export function gitRootsAvailable() {
  return roots().some((r) => r.writable);
}
