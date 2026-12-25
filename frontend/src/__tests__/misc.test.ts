import { describe, expect, it, vi } from "vitest";
import { fuzzy, matches } from "../lib/commands";
import { langOf } from "../lib/editor";
import { fmtBytes } from "../lib/store";
import { Markdown } from "../components/Markdown";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";

describe("helpers", () => {
  it("detects languages", () => {
    expect(langOf("a/train.py")).toBe("python");
    expect(langOf("src/main.rs")).toBe("rust");
    expect(langOf("k.cu")).toBe("cpp");
    expect(langOf("x.tsx")).toBe("typescript");
    expect(langOf("Cargo.toml")).toBe("toml");
    expect(langOf(".bashrc")).toBe("bash");
    expect(langOf("notes")).toBe("text");
  });
  it("matches shortcuts", () => {
    const ev = (o: Partial<KeyboardEvent>) => ({ ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, key: "", code: "", ...o }) as KeyboardEvent;
    expect(matches(ev({ ctrlKey: true, shiftKey: true, key: "P" }), "Ctrl+Shift+P")).toBe(true);
    expect(matches(ev({ ctrlKey: true, key: "p" }), "Ctrl+Shift+P")).toBe(false);
    expect(matches(ev({ ctrlKey: true, code: "Backquote", key: "`" }), "Ctrl+`")).toBe(true);
  });
  it("fuzzy-matches", () => {
    expect(fuzzy("trn", "src/train.py")).toBeGreaterThan(0);
    expect(fuzzy("xyz", "src/train.py")).toBe(-1);
    expect(fuzzy("train", "train.py")).toBeGreaterThan(fuzzy("train", "t/r/a/i/n.py"));
  });
  it("formats sizes", () => {
    expect(fmtBytes(0)).toBe("0 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(null)).toBe("–");
  });
});

describe("markdown rendering treats content as untrusted", () => {
  it("strips scripts, handlers, remote images and javascript: links", () => {
    const html = renderToStaticMarkup(createElement(Markdown, {
      text: '# Hi\n<script>alert(1)</script>\n<img src="https://tracker.example/p.png" onerror="alert(2)">\n[x](javascript:alert(3)) <a href="https://ok.example">ok</a>\n<iframe src="https://e.example"></iframe>',
    }));
    expect(html).not.toMatch(/<script|onerror|href="javascript:|<iframe|tracker\.example/i);
    expect(html).toContain("<h1");
    expect(html).toMatch(/href="https:\/\/ok\.example"[^>]*rel="noopener noreferrer nofollow"|rel="noopener noreferrer nofollow"[^>]*href="https:\/\/ok\.example"/);
  });
});

describe("terminal panes", () => {
  it("show exactly one terminal per pane when switching", async () => {
    const { mount } = await import("../lib/terminals");
    const slot = document.createElement("div");
    document.body.appendChild(slot);
    mount(1, slot);
    mount(2, slot);
    expect(slot.childElementCount).toBe(1);
    mount(1, slot);
    expect(slot.childElementCount).toBe(1);
  });
});

describe("terminal replay", () => {
  it("applies each recorded size only after the bytes before it are parsed", async () => {
    const { replay } = await import("../lib/terminals");
    const log: string[] = [];
    const pending: (() => void)[] = [];
    const term = {
      cols: 80,
      rows: 24,
      resize(c: number, r: number) {
        log.push(`resize ${c}x${r}`);
        this.cols = c;
        this.rows = r;
      },
      // Parses asynchronously, like xterm.js.
      write(d: Uint8Array, cb: () => void) {
        log.push(`write ${new TextDecoder().decode(d)}`);
        pending.push(cb);
      },
    };
    const e = { term, pendingAck: 0 } as any;
    let done = false;
    replay(1, e, new TextEncoder().encode("aaabbcc"), [[0, 100, 30], [3, 120, 40], [5, 60, 20], ["x"]], () => (done = true));
    while (pending.length) pending.shift()!();
    expect(log).toEqual(["resize 100x30", "write aaa", "resize 120x40", "write bb", "resize 60x20", "write cc"]);
    expect(done).toBe(true);
    clearTimeout(e.ackTimer);
  });
});

describe("Boundary", () => {
  it("keeps a view that throws from unmounting the rest of the IDE", async () => {
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { Boundary } = await import("../components/common");
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const quiet = vi.spyOn(console, "error").mockImplementation(() => {});
    const Broken = () => { throw new TypeError("t.requires.join is not a function"); };
    const el = document.createElement("div");
    const root = createRoot(el);
    await act(async () => {
      root.render(createElement("div", null,
        createElement(Boundary, { area: "This view", children: createElement(Broken) }),
        createElement("p", null, "status bar still here")));
    });
    expect(el.textContent).toContain("This view failed to render");
    expect(el.textContent).toContain("t.requires.join is not a function");
    expect(el.textContent).toContain("status bar still here");
    act(() => root.unmount());
    quiet.mockRestore();
  });
});

describe("media tabs", () => {
  it("never mounts a new video with the previous image URL", async () => {
    const { createRoot } = await import("react-dom/client");
    const { act } = await import("react");
    const { EditorArea } = await import("../views/EditorArea");
    const { set, setTransport } = await import("../lib/store");
    const image = { key: "a", title: "a.png", kind: "image" as const, root: "work", path: "a.png" };
    const video = { key: "b", title: "b.webm", kind: "video" as const, root: "work", path: "b.webm" };
    const div = document.createElement("div");
    const root = createRoot(div);
    const urls: string[] = [];
    const original = Element.prototype.setAttribute;
    const spy = vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function(this: Element, name, value) {
      if (this.tagName === "VIDEO" && name === "src") urls.push(value);
      original.call(this, name, value);
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("URL", {createObjectURL: (b: Blob) => "blob:" + b.type, revokeObjectURL: vi.fn()});
    setTransport({call: async () => ({size: 0})} as any);
    try {
      set({tabs: [image, video], activeTab: "a"});
      await act(async () => root.render(createElement(EditorArea)));
      expect(div.querySelector("img")?.getAttribute("src")).toBe("blob:image/png");
      await act(async () => { set({activeTab: "b"}); });
      expect(urls).toEqual(["blob:video/webm"]);
    } finally {
      await act(async () => root.unmount());
      setTransport(null);
      set({tabs: [], activeTab: null});
      spy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
