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

  describe("exchange (Kaggle's stock widgets: one frame at a time)", () => {
    const frames = (m: FakeModel) => m.sent.slice(1).map((x) => x.content);
    const start = () => {
      vi.useFakeTimers();
      const m = new FakeModel();
      const t = new Transport(m);
      m.deliver({ k: "welcome", view: t.view, info: {}, pull: true, exchange: true });
      return { m, t, reply: (msgs: any[] = []) => m.deliver({ k: "batch", view: t.view, msgs }) };
    };
    const stop = (t: Transport) => {
      t.dispose();
      vi.useRealTimers();
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
    };

    it("sends what was typed during a round trip in one frame, after the reply", async () => {
      const { m, t, reply } = start();
      try {
        expect(t.usesPullTransport).toBe(true);
        expect(t.usesExchange).toBe(true);
        t.note("term.input", { id: 1, data: "l" });
        await vi.advanceTimersByTimeAsync(0);
        expect(frames(m)).toEqual([{ k: "batch", view: t.view, msgs: [{ t: "note", m: "term.input", p: { id: 1, data: "l" } }] }]);
        // Typed while that frame is on its way: nothing is sent, however long it takes.
        t.note("term.input", { id: 1, data: "s" });
        t.note("term.input", { id: 1, data: "\r" });
        await vi.advanceTimersByTimeAsync(3000);
        expect(frames(m)).toHaveLength(1);
        // Its reply carries the echo and lets the next frame go, with both keys.
        const got: any[] = [];
        t.on("term.data", (p) => got.push(p.id));
        reply([{ t: "evt", e: "term.data", p: { id: 1 } }]);
        expect(got).toEqual([1]);
        expect(frames(m)).toHaveLength(2);
        expect(frames(m)[1].msgs.map((x: any) => x.p.data)).toEqual(["s", "\r"]);
        reply();
        expect(frames(m)).toHaveLength(2);
      } finally {
        stop(t);
      }
    });

    it("polls only until a wake-up shows that the kernel can ask for a frame", async () => {
      const { m, t, reply } = start();
      try {
        const pulls = () => frames(m).filter((x) => x.k === "pull");
        t.note("term.input", { id: 1, data: "x" });
        await vi.advanceTimersByTimeAsync(0);
        reply();
        // No wake-up seen yet: output is polled for, one frame at a time.
        await vi.advanceTimersByTimeAsync(100);
        expect(pulls()).toEqual([{ k: "pull", view: t.view }]);
        await vi.advanceTimersByTimeAsync(1000);
        expect(pulls()).toHaveLength(1);
        reply();
        // The kernel says output is waiting: fetch it at once, and say why.
        m.deliver({ k: "wake" });
        expect(pulls()).toHaveLength(2);
        expect(pulls()[1]).toEqual({ k: "pull", view: t.view, woken: true });
        reply();
        // From now on a quiet link stays quiet, also right after a request.
        t.note("term.input", { id: 1, data: "y" });
        await vi.advanceTimersByTimeAsync(0);
        reply();
        await vi.advanceTimersByTimeAsync(20000);
        expect(pulls()).toHaveLength(2);
        // A wake-up while a frame is on its way waits for that frame's reply.
        t.note("term.input", { id: 1, data: "z" });
        await vi.advanceTimersByTimeAsync(0);
        const before = frames(m).length;
        m.deliver({ k: "wake" });
        expect(frames(m)).toHaveLength(before);
        reply();
        expect(pulls()).toHaveLength(3);
        reply();
        // An unanswered request is still polled for.
        void t.call("fs.list").catch(() => {});
        await vi.advanceTimersByTimeAsync(0);
        reply();
        await vi.advanceTimersByTimeAsync(100);
        expect(pulls()).toHaveLength(4);
      } finally {
        stop(t);
      }
    });

    it("asks for nothing while the page is hidden, and catches up once when it is shown", async () => {
      const { m, t, reply } = start();
      try {
        const pulls = () => frames(m).filter((x) => x.k === "pull");
        Object.defineProperty(document, "hidden", { configurable: true, value: true });
        m.deliver({ k: "wake" });
        void t.call("fs.list").catch(() => {});
        await vi.advanceTimersByTimeAsync(0);
        reply();
        await vi.advanceTimersByTimeAsync(5000);
        expect(pulls()).toHaveLength(0);
        Object.defineProperty(document, "hidden", { configurable: true, value: false });
        await vi.advanceTimersByTimeAsync(100);
        expect(pulls()).toEqual([{ k: "pull", view: t.view, woken: true }]);
      } finally {
        stop(t);
      }
    });

    it("does not wait forever for a reply that was lost, and keeps a frame within its limit", async () => {
      const { m, t, reply } = start();
      try {
        t.note("term.input", { id: 1, data: "a" });
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 450; i++) t.note("term.input", { id: 1, data: "b" });
        await vi.advanceTimersByTimeAsync(9000);
        expect(frames(m)).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1200);
        expect(frames(m)).toHaveLength(2);
        expect(frames(m)[1].msgs).toHaveLength(200);
        reply();
        reply();
        // (The transport's own probe of a silent link travels with the last one.)
        expect(frames(m).map((x) => x.msgs.filter((n: any) => n.m === "term.input").length)).toEqual([1, 200, 200, 50]);
        expect(Math.max(...frames(m).map((x) => x.msgs.length))).toBe(200);
      } finally {
        stop(t);
      }
    });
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

  it("reports a comm the host has discarded as closed instead of throwing", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      m.deliver({ k: "welcome", view: t.view, info: {} });
      const first = t.call("fs.list").catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(m.sent[m.sent.length - 1].content.k).toBe("batch");
      // What JupyterLab does once the kernel restarted behind the widget.
      m.send = () => { throw new Error("Cannot send"); };
      const second = t.call("fs.read").catch((e) => e);
      await vi.advanceTimersByTimeAsync(0);
      expect(t.state).toBe("closed");
      for (const err of [await first, await second]) {
        expect(err).toBeInstanceOf(RpcError);
        expect(err.code).toBe("unavailable");
      }
      // The retry after "closed" and the Restart button must not throw either.
      expect(() => t.hello()).not.toThrow();
      expect(() => t.control("restart")).not.toThrow();
      expect(t.state).toBe("closed");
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

  it("says that the page is on screen when asked to, and only while it is", async () => {
    // The kernel's side stops periodic resource samples when it hears from
    // no page: a closed or hidden one must not keep a kernel looking active.
    vi.useFakeTimers();
    const hide = (value: boolean) => Object.defineProperty(document, "hidden", { configurable: true, value });
    const m = new FakeModel();
    const t = new Transport(m);
    const present = () => m.sent.filter((x) => x.content.k === "present").length;
    try {
      hide(false);
      m.deliver({ k: "welcome", view: t.view, info: {}, present_ms: 40_000 });
      await vi.advanceTimersByTimeAsync(39_000);
      expect(present()).toBe(0);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(present()).toBe(1);
      expect(m.sent.at(-1)!.content).toEqual({ k: "present", view: t.view });
      // Anything else the page sends says the same: no extra message.
      await vi.advanceTimersByTimeAsync(30_000);
      t.note("term.input", { id: 1 });
      m.deliver({ k: "batch", view: t.view, msgs: [{ t: "evt", e: "term.data", p: { id: 1 } }] });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(present()).toBe(1);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(present()).toBe(2);
      // Hidden: silence, however long. Shown again: at once.
      hide(true);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(present()).toBe(2);
      hide(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(present()).toBe(3);
    } finally {
      hide(false);
      t.dispose();
      vi.useRealTimers();
    }
  });

  it("sends nothing by itself on a transport that does not ask (Colab, Kaggle)", async () => {
    vi.useFakeTimers();
    const m = new FakeModel();
    const t = new Transport(m);
    try {
      m.deliver({ k: "welcome", view: t.view, info: {}, pull: true });
      const before = m.sent.length;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(m.sent.length).toBe(before);
    } finally {
      t.dispose();
      vi.useRealTimers();
    }
  });
});
