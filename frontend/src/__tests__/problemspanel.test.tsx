import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, set } from "../lib/store";
import { BottomPanel } from "../views/BottomPanel";

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  set({ problems: {}, bottomTab: "problems", settings: DEFAULT_SETTINGS, info: { welcome: { features: { terminal: { enabled: false, reason: "not in this test" } } } } as any });
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const item = (severity: "error" | "warning", line: number, message: string, code: string | null = null, source = "ruff") => ({ line, col: 1, endLine: line, endCol: 2, severity, code, message, source });

describe("the Problems tab", () => {
  it("says so when there is nothing, and when the check is off", () => {
    act(() => root.render(<BottomPanel />));
    expect(host.querySelector(".ks-problems")!.textContent).toContain("No problems in the open files");
    // Either tool alone still finds problems.
    act(() => set((s) => ({ settings: { ...s.settings, lint: false } })));
    expect(host.querySelector(".ks-problems")!.textContent).toContain("No problems in the open files");
    act(() => set((s) => ({ settings: { ...s.settings, languageServer: false } })));
    expect(host.querySelector(".ks-problems")!.textContent).toContain("turned off in Settings");
    // Other tabs and back again.
    act(() => set({ bottomTab: "output" }));
    act(() => set({ bottomTab: "problems" }));
    expect(host.querySelector(".ks-problems")!.textContent).toContain("turned off in Settings");
  });

  it("can be reached from Output in a browser whose scrollIntoView returns a Promise", () => {
    // What an effect returns is its cleanup; a Promise there breaks the
    // panel when Output is left ("n is not a function").
    const proto = HTMLElement.prototype as any;
    const before = proto.scrollIntoView;
    proto.scrollIntoView = () => Promise.resolve();
    try {
      act(() => set({ bottomTab: "output", output: [{ ts: 0, level: "info", text: "saved" }] }));
      act(() => root.render(<BottomPanel />));
      expect(host.querySelector(".ks-output")!.textContent).toContain("saved");
      act(() => set({ bottomTab: "problems" }));
      expect(host.querySelector(".ks-problems")).not.toBeNull();
      act(() => set({ bottomTab: "output" }));
      expect(host.querySelector(".ks-output")).not.toBeNull();
    } finally {
      proto.scrollIntoView = before;
    }
  });

  it("lists problems by file with their source and a count on the tab", () => {
    act(() => root.render(<BottomPanel />));
    act(() => set({ problems: {
      "work:a.py": { root: "work", path: "a.py", tool: "ruff", items: [item("warning", 1, "unused", "F401"), item("error", 2, "wrong type", "reportCallIssue", "basedpyright"), item("error", 3, "never closed")] },
      "work:b.py": { root: "work", path: "b.py", tool: null, items: [], note: "ruff could not check b.py: bad configuration" },
      "work:c.py": { root: "work", path: "c.py", tool: "ruff", items: [] },
    } }));
    const tab = [...host.querySelectorAll('[role="tab"]')].find((t) => t.textContent!.startsWith("Problems"))!;
    expect(tab.textContent).toBe("Problems3");
    expect(tab.querySelector(".ks-badge.err")).not.toBeNull();
    expect([...host.querySelectorAll(".ks-problems h4")].map((h) => h.textContent)).toEqual(["a.py3", "b.py"]);
    expect([...host.querySelectorAll(".ks-problem")].map((r) => r.textContent)).toEqual(["warningunusedruff F401 · Ln 1, Col 1", "errorwrong typebasedpyright reportCallIssue · Ln 2, Col 1", "errornever closedruff · Ln 3, Col 1"]);
    expect(host.querySelector(".ks-problems p")!.textContent).toContain("bad configuration");
  });
});
