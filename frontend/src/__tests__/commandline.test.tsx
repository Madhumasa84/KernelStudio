import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import { commands } from "../lib/commands";
import { lineInputOn, set, setTransport, get } from "../lib/store";
import { CommandLine } from "../views/BottomPanel";

afterEach(() => {
  setTransport(null);
  set({ lineInput: null });
  document.body.replaceChildren();
});

/** What React sees when the user types into a controlled input. */
function type(el: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
  flushSync(() => el.dispatchEvent(new Event("input", { bubbles: true })));
}
function key(el: HTMLInputElement, k: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
  flushSync(() => el.dispatchEvent(e));
  return e;
}

describe("terminal command line", () => {
  it("sends a line with Enter, recalls earlier lines, and interrupts with Ctrl+C", () => {
    const sent: any[] = [];
    setTransport({ note: (m: string, p: any) => sent.push([m, p.id, p.data]) } as any);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const term = { id: 7, name: "bash", kind: "shell", running: true, exit: null } as any;
    flushSync(() => root.render(createElement(CommandLine, { term })));
    const input = host.querySelector<HTMLInputElement>('input[aria-label="Command line for bash"]')!;
    expect(document.activeElement).toBe(input);

    // Typing is local: nothing reaches the kernel until Enter.
    type(input, "echo hi");
    expect(sent).toEqual([]);
    expect(key(input, "Enter").defaultPrevented).toBe(true);
    expect(sent).toEqual([["term.input", 7, "echo hi\r"]]);
    expect(input.value).toBe("");
    // Enter alone is a plain Return (a prompt waiting for it).
    key(input, "Enter");
    expect(sent[1]).toEqual(["term.input", 7, "\r"]);

    type(input, "ls");
    key(input, "Enter");
    type(input, "ls");
    key(input, "Enter"); // the same line again is remembered once
    type(input, "dra");
    key(input, "ArrowUp");
    expect(input.value).toBe("ls");
    key(input, "ArrowUp");
    expect(input.value).toBe("echo hi");
    expect(key(input, "ArrowUp").defaultPrevented).toBe(false); // nothing older
    expect(input.value).toBe("echo hi");
    key(input, "ArrowDown");
    key(input, "ArrowDown");
    expect(input.value).toBe("dra"); // the unsent draft is back
    expect(key(input, "ArrowDown").defaultPrevented).toBe(false);

    // Ctrl+C copies while there is text, and interrupts on an empty line.
    const n = sent.length;
    expect(key(input, "c", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(sent).toHaveLength(n);
    type(input, "");
    expect(key(input, "c", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(sent[n]).toEqual(["term.input", 7, "\u0003"]);
    // The browser must not offer to remember or correct what is typed here.
    expect(input.autocomplete).toBe("off");
    expect(input.getAttribute("spellcheck")).toBe("false");
    flushSync(() => root.unmount());
  });

  it("keeps drafts and history out of other terminals and ignores IME confirmation", () => {
    const sent: unknown[] = [];
    setTransport({ note: (_: string, p: unknown) => sent.push(p) } as any);
    const host = document.body.appendChild(document.createElement("div"));
    const root = createRoot(host);
    const switchTo = (id: number) => {
      const term = { id, name: "bash", kind: "shell", running: true };
      flushSync(() => root.render(createElement(CommandLine, { term })));
      return host.querySelector("input")!;
    };
    const first = switchTo(1);
    type(first, "echo first");
    key(first, "Enter");
    type(first, "draft");
    const second = switchTo(2);
    expect(second.value).toBe("");
    key(second, "ArrowUp");
    expect(second.value).toBe("");
    type(second, "変換");
    key(second, "Enter", { isComposing: true });
    expect(second.value).toBe("変換");
    expect(sent).toHaveLength(1);
    flushSync(() => root.unmount());
  });

  it("is on by default only where each key costs a round trip, until the user chooses", () => {
    expect(lineInputOn()).toBe(false); // not connected
    setTransport({ usesExchange: false, usesPullTransport: true } as any);
    expect(lineInputOn()).toBe(false);
    setTransport({ usesExchange: true, usesPullTransport: true } as any);
    expect(lineInputOn()).toBe(true);
    const toggle = commands().find((c) => c.id === "term.lineInput")!;
    void toggle.run();
    expect(get().lineInput).toBe(false);
    expect(lineInputOn()).toBe(false);
    void toggle.run();
    expect(lineInputOn()).toBe(true);
    setTransport({ usesExchange: false } as any);
    expect(lineInputOn()).toBe(true); // the user's choice stays
  });
});
