import { describe, expect, it, vi } from "vitest";
import { isStaleChannelReply, KERNEL_RESTARTED, RpcError, Transport, UNRESPONSIVE_AFTER_MS, type WidgetModel } from "../lib/transport";

class FakeModel implements WidgetModel {
  handlers: ((msg: any, buffers: any[]) => void)[] = [];
  sent: { content: any; buffers?: any; callbacks?: any }[] = [];
  get(name: string) { return name === "info" ? { session: "s1" } : undefined; }
  on(_e: string, cb: any) { this.handlers.push(cb); }
  off() { this.handlers = []; }
  send(content: any, callbacks?: any, buffers?: any) { this.sent.push({ content, buffers, callbacks }); }
  /** What ipykernel 7.4 replies to a message for a subshell it does not have. */
  refuse(i = this.sent.length - 1) {
    this.sent[i].callbacks?.shell?.reply?.({ content: { status: "error", ename: "UnknownSubshellError", evalue: "Unknown subshell_id 'x'" } });
  }
  deliver(msg: any, buffers: any[] = []) { this.handlers.forEach((h) => h(msg, buffers)); }
}

describe("Transport", () => {
  it("batches requests with binary buffers and resolves replies", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    expect(m.sent[0].content).toEqual({ k: "hello", view: t.view, focused: expect.any(Boolean) });
    m.deliver({ k: "welcome", view: t.view, info: { alive: true } });
    expect(t.state).toBe("connected");

    const p1 = t.call("fs.list", { root: "w" });
    t.note("term.input", { id: 1 }, new Uint8Array([1, 2, 3]));
    await vi.advanceTimersByTimeAsync(50);
    const batch = m.sent[m.sent.length - 1];
    expect(batch.content.k).toBe("batch");
    expect(batch.content.msgs).toHaveLength(2);
    expect(batch.content.msgs[1].a).toBe(0);
    expect(new Uint8Array(batch.buffers[0])).toEqual(new Uint8Array([1, 2, 3]));

    const id = batch.content.msgs[0].id;
    m.deliver({ k: "batch", view: t.view, msgs: [{ t: "res", id, ok: true, r: { entries: [] } }] });
    await expect(p1).resolves.toEqual({ entries: [] });
    vi.useRealTimers();
  });

  it("maps errors, ignores other views, and reports takeover", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    m.deliver({ k: "welcome", view: t.view, info: {} });
    const p = t.call("fs.read", {});
    await vi.advanceTimersByTimeAsync(50);
    const id = m.sent[m.sent.length - 1].content.msgs[0].id;
    // A reply addressed to another view must not resolve our request.
    m.deliver({ k: "batch", view: "someone-else", msgs: [{ t: "res", id, ok: true, r: 1 }] });
    expect(t.state).toBe("inactive");
    m.deliver({ k: "batch", view: t.view, msgs: [{ t: "res", id, ok: false, e: { code: "read_only", message: "nope", hint: "copy it" } }] });
    const err = await p.catch((e) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect(err.code).toBe("read_only");
    vi.useRealTimers();
  });

  it("delivers events with attachments to subscribers", () => {
    const m = new FakeModel();
    const t = new Transport(m);
    m.deliver({ k: "welcome", view: t.view, info: {} });
    const got: any[] = [];
    const off = t.on("term.data", (p, att) => got.push([p.id, att && Array.from(att)]));
    m.deliver({ k: "batch", view: t.view, msgs: [{ t: "evt", e: "term.data", p: { id: 3 }, a: 0 }] }, [new Uint8Array([104, 105]).buffer]);
    off();
    m.deliver({ k: "batch", view: t.view, msgs: [{ t: "evt", e: "term.data", p: { id: 4 } }] });
    expect(got).toEqual([[3, [104, 105]]]);
  });

  it("flags a busy kernel when requests stall", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    m.deliver({ k: "welcome", view: t.view, info: {} });
    void t.call("fs.list", {}).catch(() => {});
    await vi.advanceTimersByTimeAsync(2100);
    expect(t.state).toBe("waiting");
    t.dispose();
    vi.useRealTimers();
  });
  it("pulls delayed Colab requests once at a time and confirms delivery", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      m.deliver({ k: "welcome", view: t.view, info: {}, pull: true });
      expect(t.usesPullTransport).toBe(true);
      const reply = t.call("fs.list");
      await vi.advanceTimersByTimeAsync(99);
      expect(m.sent.filter(x => x.content.k === "pull")).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(m.sent.filter(x => x.content.k === "pull")).toHaveLength(1);
      m.deliver({ k: "batch", view: t.view, msgs: [] });
      await vi.advanceTimersByTimeAsync(100);
      expect(m.sent.filter(x => x.content.k === "pull")).toHaveLength(2);
      m.deliver({ k: "batch", view: t.view, msgs: [{ t: "res", id: "f:1", ok: true, r: 42 }] });
      expect(await reply).toBe(42);
      expect(m.sent[m.sent.length - 1].content).toEqual({ k: "received", view: t.view });
      t.dispose();
      await vi.advanceTimersByTimeAsync(10000);
      expect(m.sent.filter(x => x.content.k === "pull")).toHaveLength(2);
    } finally {
      t.dispose();
      vi.useRealTimers();
    }
  });

  it("recognizes only the unknown-subshell refusal as a restarted kernel", () => {
    expect(isStaleChannelReply({ content: { status: "error", ename: "UnknownSubshellError", evalue: "Unknown subshell_id 'a'" } })).toBe(true);
    expect(isStaleChannelReply({ content: { status: "error", ename: "KeyError", evalue: "Unknown subshell_id 'a'" } })).toBe(true);
    expect(isStaleChannelReply({ content: { status: "ok" } })).toBe(false);
    expect(isStaleChannelReply({ content: { status: "error", ename: "ValueError", evalue: "bad" } })).toBe(false);
    expect(isStaleChannelReply(undefined)).toBe(false);
  });

  it("goes stale when the kernel refuses this page's messages, failing pending requests", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      m.deliver({ k: "welcome", view: t.view, info: { alive: true } });
      expect(t.usesPullTransport).toBe(false);
      const p = t.call("fs.list", {});
      await vi.advanceTimersByTimeAsync(10);
      m.refuse();
      expect(t.state).toBe("stale");
      const err = await p.catch((e) => e);
      expect(err).toBeInstanceOf(RpcError);
      expect(err.code).toBe("kernel_restarted");
      expect(err.message).toBe(KERNEL_RESTARTED);
      // Nothing more is sent, and later traffic cannot make it look connected.
      const n = m.sent.length;
      t.note("term.input", { id: 1 });
      void t.call("fs.list", {}).catch(() => {});
      await vi.advanceTimersByTimeAsync(5000);
      m.deliver({ k: "batch", view: t.view, msgs: [] });
      expect(m.sent.length).toBe(n);
      expect(t.state).toBe("stale");
      // Ordinary error replies (none in practice for comm messages) are ignored.
      const m2 = new FakeModel();
      const t2 = new Transport(m2);
      m2.sent[0].callbacks.shell.reply({ content: { status: "error", ename: "ValueError", evalue: "x" } });
      expect(t2.state).toBe("connecting");
      t2.dispose();
    } finally {
      t.dispose();
      vi.useRealTimers();
    }
  });

  it("reports a hello that is never answered as unresponsive, and recovers on welcome", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_AFTER_MS - 1000);
      expect(t.state).toBe("connecting");
      await vi.advanceTimersByTimeAsync(2000);
      expect(t.state).toBe("unresponsive");
      m.deliver({ k: "welcome", view: t.view, info: { alive: true } });
      expect(t.state).toBe("connected");
    } finally {
      t.dispose();
      vi.useRealTimers();
    }
  });

  it("turns a long-stuck request unresponsive and back once anything answers", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      m.deliver({ k: "welcome", view: t.view, info: {} });
      void t.call("fs.list", {}).catch(() => {});
      await vi.advanceTimersByTimeAsync(2100);
      expect(t.state).toBe("waiting");
      await vi.advanceTimersByTimeAsync(UNRESPONSIVE_AFTER_MS);
      expect(t.state).toBe("unresponsive");
      const id = m.sent.find((x) => x.content.k === "batch")!.content.msgs[0].id;
      m.deliver({ k: "batch", view: t.view, msgs: [{ t: "res", id, ok: true, r: 1 }] });
      expect(t.state).toBe("connected");
    } finally {
      t.dispose();
      vi.useRealTimers();
    }
  });

  it("pings once when input gets no reply, so a dead channel becomes visible", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      m.deliver({ k: "welcome", view: t.view, info: {} });
      const pings = () => m.sent.filter((x) => x.content.k === "batch" && x.content.msgs.some((g: any) => g.m === "session.ping")).length;
      // Echoed input: no ping.
      t.note("term.input", { id: 1 });
      await vi.advanceTimersByTimeAsync(100);
      m.deliver({ k: "batch", view: t.view, msgs: [{ t: "evt", e: "term.data", p: { id: 1 } }] });
      await vi.advanceTimersByTimeAsync(5000);
      expect(pings()).toBe(0);
      // Unanswered input: exactly one ping, which then shows as waiting.
      t.note("term.input", { id: 1 });
      t.note("term.input", { id: 1 });
      await vi.advanceTimersByTimeAsync(10000);
      expect(pings()).toBe(1);
      expect(t.state).toBe("waiting");
    } finally {
      t.dispose();
      vi.useRealTimers();
    }
  });
});
