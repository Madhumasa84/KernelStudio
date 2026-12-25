import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/files", async (original) => ({ ...(await original<typeof import("../lib/files")>()), openFile: vi.fn(async () => {}) }));

import { openFile } from "../lib/files";
import { commands } from "../lib/commands";
import { get, set, setTransport } from "../lib/store";
import { RpcError } from "../lib/transport";
import { openRepository, repoFolder, repoUrl } from "../views/Git";

const INFO = { welcome: { roots: [{ id: "work", label: "Work", path: "/w", writable: true }] } };

/** A runtime that knows `git.clone` and reports what it was asked. */
function runtime(opts: { exists?: boolean; files?: string[] } = {}) {
  const calls: [string, any][] = [];
  const handlers = new Map<string, Set<(p: any) => void>>();
  const transport = {
    calls,
    emit: (event: string, p: any) => handlers.get(event)?.forEach((h) => h(p)),
    on(event: string, h: (p: any) => void) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(h);
      return () => handlers.get(event)!.delete(h);
    },
    note() {},
    async call(m: string, p: any = {}) {
      calls.push([m, p]);
      if (m === "git.clone") {
        if (opts.exists) throw new RpcError({ code: "already_exists", message: `${p.name} already exists` });
        if (!p.confirm) throw new RpcError({ code: "confirmation_required", message: "cloning a remote repository" });
        return { terminal: { id: 7, name: `git clone ${p.name}`, kind: "git", state: "running", meta: { git: "clone", target: p.name } } };
      }
      if (m === "term.list") return { terminals: [{ id: 7, state: "running" }] };
      if (m === "term.create") return { id: 8, name: p.name, kind: p.kind, state: "running" };
      if (m === "fs.list") return { path: p.path, total: (opts.files ?? []).length, entries: (opts.files ?? []).slice(p.offset, p.offset + p.limit).map((name) => ({ name, kind: "file", size: 1, mtime: 0 })) };
      return {};
    },
  };
  setTransport(transport as any);
  set({ info: INFO as any });
  return transport;
}

/** Let pending promise callbacks run. */
const settle = () => new Promise((r) => setTimeout(r, 0));

async function answer(title: string, yes: boolean) {
  await settle();
  const dialog = get().dialog;
  expect(dialog?.title).toBe(title);
  set({ dialog: null });
  dialog!.resolve(yes);
  await settle();
}

afterEach(() => {
  setTransport(null);
  set({ info: {} as any, dialog: null, toasts: [], terms: [], activeTerm: null });
  vi.mocked(openFile).mockClear();
});

describe("opening a repository", () => {
  it("reads owner/name as GitHub and names the folder as git does", () => {
    expect(repoUrl(" karpathy/nanoGPT ")).toBe("https://github.com/karpathy/nanoGPT");
    expect(repoUrl("https://gitlab.com/a/b.git")).toBe("https://gitlab.com/a/b.git");
    expect(repoUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
    expect(repoUrl("a/b/c")).toBe("a/b/c");
    expect(repoFolder("https://github.com/karpathy/nanoGPT")).toBe("nanoGPT");
    expect(repoFolder("https://gitlab.com/a/b.git/")).toBe("b");
    expect(repoFolder("git@github.com:a/b.git")).toBe("b");
  });

  it("is in the command palette", () => {
    expect(commands().some((c) => c.id === "git.openRepository")).toBe(true);
  });

  it("clones only after the user confirms", async () => {
    const rt = runtime();
    const done = openRepository("karpathy/nanoGPT");
    await answer("Clone repository?", false);
    await done;
    expect(rt.calls.filter(([m]) => m === "git.clone").map(([, p]) => p.confirm)).toEqual([undefined]);
    expect(get().terms).toEqual([]);
  });

  it("opens the folder and README after the clone and offers to install the requirements", async () => {
    const rt = runtime({ files: ["README.md", "requirements.txt", "train.py"] });
    const done = openRepository("karpathy/nanoGPT");
    await answer("Clone repository?", true);
    await done;
    expect(rt.calls.find(([m, p]) => m === "git.clone" && p.confirm)?.[1]).toEqual({ root: "work", path: "", url: "https://github.com/karpathy/nanoGPT", name: "nanoGPT", confirm: true });
    expect(get().activeTerm).toBe(7);
    expect(openFile).not.toHaveBeenCalled();

    rt.emit("term.exit", { id: 7, code: 0 });
    await answer("Install the repository's requirements?", true);
    expect(openFile).toHaveBeenCalledWith("work", "nanoGPT/README.md");
    expect(get().activity).toBe("files");
    const install = rt.calls.find(([m]) => m === "term.create")?.[1];
    expect(install).toMatchObject({ kind: "snippet", lang: "sh", cwd: { root: "work", path: "nanoGPT" } });
    expect(install.code).toContain("-m pip install -r requirements.txt");
  });

  it("installs nothing unless the user says so, and offers nothing without a requirements file", async () => {
    let rt = runtime({ files: ["README.rst", "requirements.txt"] });
    let done = openRepository("https://example.org/a/b.git");
    await answer("Clone repository?", true);
    await done;
    rt.emit("term.exit", { id: 7, code: 0 });
    await answer("Install the repository's requirements?", false);
    expect(openFile).toHaveBeenCalledWith("work", "b/README.rst");
    expect(rt.calls.some(([m]) => m === "term.create")).toBe(false);

    rt = runtime({ files: ["setup.py"] });
    done = openRepository("https://example.org/a/c.git");
    await answer("Clone repository?", true);
    await done;
    rt.emit("term.exit", { id: 7, code: 0 });
    await settle();
    expect(get().dialog).toBeNull();
    expect(rt.calls.some(([m]) => m === "term.create")).toBe(false);
  });

  it("finds the README and requirements beyond the first directory page", async () => {
    const rt = runtime({ files: [...Array.from({ length: 501 }, (_, i) => "a" + i), "README.md", "requirements.txt"] });
    const done = openRepository("a/b");
    await answer("Clone repository?", true);
    await done;
    rt.emit("term.exit", { id: 7, code: 0 });
    await answer("Install the repository's requirements?", false);
    expect(openFile).toHaveBeenCalledWith("work", "b/README.md");
  });

  it("does not offer a clone from launch or the palette on restricted hosts", async () => {
    const rt = runtime();
    set({ info: { ...INFO, capabilities: { features: { terminal: { enabled: false, reason: "No shell" } } } } as any });
    await openRepository("a/b");
    await openRepository();
    expect(get().dialog).toBeNull();
    expect(rt.calls).toEqual([]);
  });

  it("opens nothing when the clone fails", async () => {
    const rt = runtime({ files: ["README.md", "requirements.txt"] });
    const done = openRepository("a/b");
    await answer("Clone repository?", true);
    await done;
    rt.emit("term.exit", { id: 7, code: 128 });
    await settle();
    expect(openFile).not.toHaveBeenCalled();
    expect(get().dialog).toBeNull();
    expect(rt.calls.some(([m]) => m === "fs.list")).toBe(false);
  });

  it("shows a folder that is already there instead of cloning", async () => {
    const rt = runtime({ exists: true, files: ["README.md", "requirements.txt"] });
    await openRepository("a/b");
    await settle();
    expect(get().dialog).toBeNull();
    expect(get().toasts.map((t) => t.text)).toEqual(["b already exists in the workspace."]);
    expect(rt.calls.some(([m, p]) => m === "fs.list" && p.path === "b")).toBe(true);
    expect(openFile).not.toHaveBeenCalled();
    expect(rt.calls.some(([m]) => m === "term.create")).toBe(false);

    set({ toasts: [] });
    await openRepository("a/b", true);
    expect(get().toasts).toEqual([]);
  });
});
