import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { commands } from "../lib/commands";
import { buffers, closeTab, openFile } from "../lib/files";
import { NO_CONFIG, configError, isConfigured, parseEnv, readConfigs, runRequest, splitWords } from "../lib/run";
import { DEFAULT_SETTINGS, get, loadSettings, set, setRunConfig, setTransport, storeSettings, updateSettings } from "../lib/store";
import { runAgain, runPath } from "../lib/terminals";
import { EditorArea, runFile } from "../views/EditorArea";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const INFO = { welcome: { roots: [{ id: "work", label: "Work", path: "/w", writable: true }], features: { terminal: { enabled: true } } } };
const enc = (s: string) => new TextEncoder().encode(s);

/** A runtime with files, stored settings and terminals that only record how they were started. */
function runtime(files: Record<string, string>, stored: any = {}) {
  const rt = { files, stored, calls: [] as [string, any][], runs: [] as any[], slow: 0 };
  const reply = async (m: string, p: any) => {
    rt.calls.push([m, p]);
    if (m === "fs.read") return { r: { revision: `r:${files[p.path]}`, binary: false }, att: enc(files[p.path]) };
    if (m === "fs.write") {
      files[p.path] = p.content;
      return { r: { revision: `r:${p.content}` } };
    }
    if (m === "settings.get") {
      const now = JSON.parse(JSON.stringify(rt.stored));
      if (rt.slow) await new Promise((r) => setTimeout(r, rt.slow));
      return { r: { settings: now } };
    }
    if (m === "settings.set") {
      rt.stored = p.settings;
      return { r: { settings: p.settings } };
    }
    if (m === "term.create") {
      rt.runs.push(p);
      return { r: { id: rt.runs.length, name: `run: ${p.file?.path}`, kind: p.kind, pid: 1, state: "running", meta: { run: p.file } } };
    }
    if (m === "code.lint") return { r: { path: p.path, revision: `r:${files[p.path]}`, tool: null, problems: [], truncated: false } };
    return { r: {} };
  };
  setTransport({ request: reply, call: async (m: string, p: any) => (await reply(m, p)).r, note: () => {} } as any);
  set({ info: INFO as any, tabs: [], activeTab: null, terms: [], activeTerm: null, problems: {}, output: [], toasts: [], dialog: null,
    runConfigs: {}, lastRun: null, runOptions: null, settings: { ...DEFAULT_SETTINGS, autosave: false } });
  return rt;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const t of [...get().tabs]) {
    set((s) => ({ tabs: s.tabs.map((x) => ({ ...x, dirty: false })) }));
    await closeTab(t.key);
  }
  setTransport(null);
  document.body.replaceChildren();
});

describe("run options as typed", () => {
  it("splits arguments like a command line, and expands nothing", () => {
    expect(splitWords("")).toEqual([]);
    expect(splitWords("  --epochs 3\t--lr=1e-3  ")).toEqual(["--epochs", "3", "--lr=1e-3"]);
    expect(splitWords(`--name "my run" 'it''s' a\\ b`)).toEqual(["--name", "my run", "its", "a b"]);
    expect(splitWords(`"" '' x`)).toEqual(["", "", "x"]);
    expect(splitWords(`"say \\"hi\\" \\n" '\\n' \\"`)).toEqual([`say "hi" \\n`, "\\n", `"`]);
    expect(splitWords("$HOME `id` $(id) *.py ~ ; && |")).toEqual(["$HOME", "`id`", "$(id)", "*.py", "~", ";", "&&", "|"]);
    expect(() => splitWords(`--name "my run`)).toThrow('a " is not closed');
    expect(() => splitWords("it's")).toThrow("a ' is not closed");
  });

  it("reads NAME=value lines", () => {
    expect(parseEnv("")).toEqual({});
    expect(parseEnv("A=1\n\n  # a note\nB_2 = two words \nEMPTY=\nURL=http://x/?a=b")).toEqual({ A: "1", B_2: " two words", EMPTY: "", URL: "http://x/?a=b" });
    for (const bad of ["JUSTNAME", "1A=x", "A-B=x", "=x", "export A=1"]) expect(() => parseEnv(bad), bad).toThrow("is not NAME=value");
  });

  it("makes the request, with only what was set", () => {
    expect(runRequest("work", "a/train.py")).toEqual({ kind: "run", file: { root: "work", path: "a/train.py" } });
    expect(runRequest("work", "a/train.py", { args: `--epochs 3 "two words"`, env: "SEED=7", cwd: " /a/out/ ", interpreter: "python3.11 -X dev" })).toEqual({
      kind: "run", file: { root: "work", path: "a/train.py" }, args: ["--epochs", "3", "two words"], env: { SEED: "7" },
      cwd: { root: "work", path: "a/out" }, interpreter: ["python3.11", "-X", "dev"],
    });
    // "/" is the workspace root itself.
    expect(runRequest("work", "a/train.py", { ...NO_CONFIG, cwd: "/" }).cwd).toEqual({ root: "work", path: "" });
    expect(configError({ ...NO_CONFIG, args: `"open` })).toBe('a " is not closed');
    expect(configError({ ...NO_CONFIG, env: "nope" })).toBe('"nope" is not NAME=value');
    expect(configError({ ...NO_CONFIG, args: "--ok" })).toBeNull();
    expect(isConfigured(undefined)).toBe(false);
    expect(isConfigured({ ...NO_CONFIG, env: " \n" })).toBe(false);
    expect(isConfigured({ ...NO_CONFIG, cwd: "x" })).toBe(true);
  });

  it("keeps only real configurations from stored settings", () => {
    expect(readConfigs(undefined)).toEqual({});
    expect(readConfigs("x")).toEqual({});
    expect(readConfigs({
      "work:a.py": { args: "--x", env: 5, extra: "dropped" },
      "work:b.py": { args: "", env: "", cwd: "", interpreter: "" },
      "work:c.py": null,
      "work:d.py": ["--x"],
      "work:e.py": "--x",
    })).toEqual({ "work:a.py": { args: "--x", env: "", cwd: "", interpreter: "" } });
  });
});

describe("run options are kept with the settings", () => {
  it("stores them beside the other settings, and forgets an emptied one", async () => {
    vi.useFakeTimers();
    const rt = runtime({}, { ui: { theme: "dark" }, agents: { custom: [] } });
    setRunConfig("work:a.py", { ...NO_CONFIG, args: "--one" });
    setRunConfig("work:a.py", { ...NO_CONFIG, args: "--one --two" });
    setRunConfig("work:b.py", { ...NO_CONFIG, env: "A=1" });
    await vi.advanceTimersByTimeAsync(600);
    expect(rt.calls.filter(([m]) => m === "settings.set").length).toBe(1);
    expect(rt.stored).toEqual({
      ui: { theme: "dark" }, agents: { custom: [] },
      run: { "work:a.py": { ...NO_CONFIG, args: "--one --two" }, "work:b.py": { ...NO_CONFIG, env: "A=1" } },
    });
    setRunConfig("work:a.py", NO_CONFIG);
    await vi.advanceTimersByTimeAsync(600);
    expect(rt.stored.run).toEqual({ "work:b.py": { ...NO_CONFIG, env: "A=1" } });
    // A new session reads them back.
    set({ runConfigs: {} });
    await loadSettings();
    expect(get().runConfigs).toEqual({ "work:b.py": { ...NO_CONFIG, env: "A=1" } });
  });

  it("does not lose one kind of change to another made at the same moment", async () => {
    const rt = runtime({}, { keep: 1 });
    rt.slow = 20;
    // Each reads the stored settings, changes its part and writes all of them.
    await Promise.all([
      storeSettings((cur) => ({ ...cur, ui: { theme: "light" } })),
      storeSettings((cur) => ({ ...cur, run: { "work:a.py": { ...NO_CONFIG, args: "-v" } } })),
      storeSettings((cur) => ({ ...cur, agents: { custom: [] } })),
    ]);
    expect(rt.stored).toEqual({ keep: 1, ui: { theme: "light" }, run: { "work:a.py": { ...NO_CONFIG, args: "-v" } }, agents: { custom: [] } });
    // The two debounced writers: a setting and a run option changed together.
    vi.useFakeTimers();
    updateSettings({ tabSize: 2 });
    setRunConfig("work:z.py", { ...NO_CONFIG, cwd: "out" });
    await vi.advanceTimersByTimeAsync(700);
    expect(rt.stored.ui.tabSize).toBe(2);
    expect(rt.stored.run).toEqual({ "work:z.py": { ...NO_CONFIG, cwd: "out" } });
    expect(rt.stored.keep).toBe(1);
  });

  it("a failed write does not stop later ones", async () => {
    const rt = runtime({}, {});
    await expect(storeSettings(() => { throw new Error("bad change"); })).rejects.toThrow("bad change");
    await storeSettings((cur) => ({ ...cur, ok: true }));
    expect(rt.stored).toEqual({ ok: true });
  });
});

describe("Run", () => {
  it("starts the file as its options say, and Run again repeats the last run from anywhere", async () => {
    const rt = runtime({ "train.py": "print(1)\n", "utils.py": "x = 1\n" });
    await openFile("work", "train.py");
    await runFile();
    expect(rt.runs).toEqual([{ kind: "run", file: { root: "work", path: "train.py" }, cols: 100, rows: 30 }]);
    expect(get().lastRun).toEqual({ root: "work", path: "train.py" });

    setRunConfig("work:train.py", { args: "--epochs 3", env: "SEED=7", cwd: "", interpreter: "" });
    await openFile("work", "utils.py");
    expect(get().activeTab).toBe("work:utils.py");
    await runAgain();
    expect(rt.runs[1]).toEqual({ kind: "run", file: { root: "work", path: "train.py" }, args: ["--epochs", "3"], env: { SEED: "7" }, cols: 100, rows: 30 });
    // The palette command and its shortcut do the same.
    const again = commands().find((c) => c.id === "run.again")!;
    expect(again.keys).toBe("Ctrl+Shift+F5");
    await again.run();
    expect(rt.runs.length).toBe(3);
    expect(get().activeTab).toBe("work:utils.py");
  });

  it("saves the file it runs first, when that file is open and edited", async () => {
    const rt = runtime({ "train.py": "print(1)\n" });
    await openFile("work", "train.py");
    const b = buffers.get("work:train.py")!;
    b.state = b.state.update({ changes: { from: 0, insert: "# new\n" } }).state;
    set((s) => ({ tabs: s.tabs.map((t) => ({ ...t, dirty: true })) }));
    await runPath("work", "train.py");
    expect(rt.files["train.py"]).toBe("# new\nprint(1)\n");
    const order = rt.calls.map(([m]) => m).filter((m) => m === "fs.write" || m === "term.create");
    expect(order).toEqual(["fs.write", "term.create"]);
  });

  it("does not start anything from options that are not valid, and shows them", async () => {
    const rt = runtime({ "train.py": "print(1)\n" });
    await openFile("work", "train.py");
    setRunConfig("work:train.py", { ...NO_CONFIG, args: `--name "open` });
    await runFile();
    expect(rt.runs).toEqual([]);
    expect(get().runOptions).toBe("work:train.py");
    expect(get().lastRun).toBeNull();
    expect(JSON.stringify(get().dialog ?? get().toasts)).toContain("is not closed");
  });

  it("says so when nothing has been run, and finds the last run again after a reload", async () => {
    const rt = runtime({ "a.py": "", "b.py": "" });
    await runAgain();
    expect(rt.runs).toEqual([]);
    expect(get().toasts.at(-1)!.text).toContain("Nothing has been run yet");
    // The page was loaded again: the terminals are listed, the last run is not remembered.
    set({ terms: [
      { id: 1, name: "run: a.py", kind: "run", running: false, exit: { code: 0 }, meta: { run: { root: "work", path: "a.py" } } },
      { id: 2, name: "run: b.py", kind: "run", running: false, exit: { code: 0 }, meta: { run: { root: "work", path: "b.py" } } },
      { id: 3, name: "bash", kind: "shell", running: true, exit: null, meta: {} },
    ] as any });
    await runAgain();
    expect(rt.runs.map((r) => r.file.path)).toEqual(["b.py"]);
  });
});

describe("the run options form", () => {
  const field = (host: HTMLElement, label: string) =>
    [...host.querySelectorAll(".ks-run-options label")].find((l) => l.textContent!.startsWith(label))!.querySelector("input, textarea") as HTMLInputElement;
  const type = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    act(() => { el.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  const button = (host: HTMLElement, name: string) =>
    [...host.querySelectorAll("button")].find((b) => b.textContent!.trim() === name || b.getAttribute("aria-label")?.startsWith(name)) as HTMLButtonElement;

  it("opens from the toolbar, keeps what is typed, runs with it and clears", async () => {
    const rt = runtime({ "train.py": "print(1)\n" });
    await openFile("work", "train.py");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(<EditorArea />));
    expect(host.querySelector(".ks-run-options")).toBeNull();
    const toggle = button(host, "Run options");
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    act(() => toggle.click());
    expect(host.querySelector(".ks-run-options")).not.toBeNull();

    type(field(host, "Arguments"), `--epochs 3 "two words"`);
    type(field(host, "Environment"), "SEED=7\nNAME=a b");
    type(field(host, "Working folder"), "out");
    expect(get().runConfigs["work:train.py"]).toEqual({ args: `--epochs 3 "two words"`, env: "SEED=7\nNAME=a b", cwd: "out", interpreter: "" });
    expect(field(host, "Arguments").value).toBe(`--epochs 3 "two words"`);

    // What is wrong is said in the form, and Run waits for it to be put right.
    type(field(host, "Environment"), "SEED");
    expect(host.querySelector('.ks-run-options [role="alert"]')!.textContent).toBe('"SEED" is not NAME=value');
    expect(button(host.querySelector(".ks-run-options")!, "Run").disabled).toBe(true);
    type(field(host, "Environment"), "SEED=7");
    expect(host.querySelector('.ks-run-options [role="alert"]')).toBeNull();

    // Enter in a field runs the file.
    await act(async () => {
      host.querySelector<HTMLFormElement>(".ks-run-options")!.requestSubmit();
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(rt.runs).toEqual([{ kind: "run", file: { root: "work", path: "train.py" }, args: ["--epochs", "3", "two words"], env: { SEED: "7" }, cwd: { root: "work", path: "out" }, cols: 100, rows: 30 }]);

    // Closed, the toolbar still shows that this file has options.
    act(() => button(host, "Close run options").click());
    expect(host.querySelector(".ks-run-options")).toBeNull();
    expect(button(host, "Run options").getAttribute("aria-pressed")).toBe("true");
    act(() => button(host, "Run options").click());
    act(() => button(host.querySelector(".ks-run-options")!, "Clear").click());
    expect(get().runConfigs).toEqual({});
    expect(field(host, "Arguments").value).toBe("");
    act(() => root.unmount());
  });

  it("gives a file without a known interpreter a Run button once one is named", async () => {
    runtime({ "notes.txt": "hello\n" });
    await openFile("work", "notes.txt");
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    act(() => root.render(<EditorArea />));
    expect(button(host, "Run options")).toBeUndefined();
    // The command palette reaches the options of any file.
    await act(async () => { await commands().find((c) => c.id === "run.options")!.run(); });
    type(field(host, "Interpreter"), "wc -l");
    expect([...host.querySelectorAll(".ks-editor-toolbar button")].some((b) => b.textContent!.trim() === "Run")).toBe(true);
    act(() => root.unmount());
  });
});
