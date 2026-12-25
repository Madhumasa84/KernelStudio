// Browser side of the notebook transport.
//
// Messages to the kernel are batched per animation frame; binary data rides
// in comm buffers. Every request gets a promise; events fan out to
// subscribers. Terminal output never touches React state: subscribers write
// straight into xterm.js.

export interface ErrorBody {
  code: string;
  message: string;
  hint?: string;
  details?: unknown;
}

export class RpcError extends Error {
  code: string;
  hint?: string;
  details?: any;
  constructor(e: ErrorBody) {
    super(e.message);
    this.code = e.code;
    this.hint = e.hint;
    this.details = e.details;
  }
}

export interface Reply<T = any> {
  r: T;
  att: Uint8Array | null;
}

/**
 * connecting: hello sent, no welcome yet. waiting: a request is slow (usually a
 * busy notebook cell). unresponsive: nothing answered for a long time; the
 * kernel may be busy or gone. stale: the kernel rejected our messages because
 * this page still addresses a kernel that was restarted elsewhere. inactive:
 * another output cell holds the session. closed: the runtime stopped.
 */
export type ConnState = "connecting" | "connected" | "waiting" | "unresponsive" | "stale" | "inactive" | "closed";

/** Minimal slice of the anywidget model API that we use. */
export interface WidgetModel {
  get(name: string): any;
  on(event: string, cb: (...args: any[]) => void): void;
  off(event: string, cb?: (...args: any[]) => void): void;
  send(content: any, callbacks?: any, buffers?: ArrayBuffer[] | ArrayBufferView[]): void;
  /** The host's widget manager, where anywidget exposes one (see subshell.ts). */
  widget_manager?: any;
}

type Pending = { resolve: (r: Reply) => void; reject: (e: Error) => void; sent: number; m: string; long: boolean; timer?: ReturnType<typeof setTimeout> };
type Outgoing = { msg: any; att?: Uint8Array };
type Handler = (p: any, att: Uint8Array | null) => void;

const WAITING_AFTER_MS = 1500;
/** A request (or the hello) unanswered this long turns the state "unresponsive". */
export const UNRESPONSIVE_AFTER_MS = 30_000;
/** Notes (terminal input) get no reply. After this much silence following
 * one, a single session.ping makes the silence measurable. */
const PROBE_AFTER_MS = 3000;
const PULL_POLL_MS = 100;
/** Messages in one exchange frame (the kernel side accepts 256 attachments). */
const MAX_EXCHANGE_MSGS = 200;
const PULL_TIMEOUT_MS = 10_000;
export const KERNEL_RESTARTED = "Notebook kernel restarted. Reload the page and relaunch KernelStudio.";

/** ipykernel 7.4+ answers a message addressed to a subshell that no longer
 * exists with this error. JupyterLab keeps the subshell id of a kernel that was
 * restarted without its involvement (for example through the server's REST
 * API), so every widget message from this page is refused until a reload. */
export function isStaleChannelReply(msg: any): boolean {
  const c = msg?.content;
  return c?.status === "error" && (c.ename === "UnknownSubshellError" || /unknown subshell/i.test(String(c.evalue ?? "")));
}

function toBytes(b: any): Uint8Array {
  if (b instanceof Uint8Array) return b;
  if (b instanceof DataView) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  if (b instanceof ArrayBuffer) return new Uint8Array(b);
  if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  return new Uint8Array(0);
}

export class Transport {
  readonly view = Math.random().toString(36).slice(2, 12);
  state: ConnState = "connecting";
  info: any = {};
  private pull = false;
  private pullSent = 0;
  private pullTimer?: ReturnType<typeof setInterval>;
  /** A pull transport that carries one frame at a time, where the reply to
   * every frame brings the output that was ready (Kaggle's stock widgets). */
  private exchange = false;
  /** Exchange: when the frame in flight was sent; 0 with none. */
  private inFlight = 0;
  /** Exchange: the kernel said that output is waiting for a frame. */
  private woken = false;
  /** Exchange: a wake-up has reached this page, so output needs no polling. */
  private pushes = false;
  private wasHidden = false;
  /** How often to tell the kernel's side that this page is on screen; 0:
   * never (see checkPresent). */
  private presentMs = 0;
  /** When this page last sent anything. */
  private sentAt = 0;
  private lastRequest = 0;
  /** When the first hello went out; 0 once a welcome arrived. */
  private helloAt = 0;
  private noteAt = 0;
  private probing = false;
  private confirmed = false;
  private next = 0;
  private pending = new Map<string, Pending>();
  private handlers = new Map<string, Set<Handler>>();
  private queue: Outgoing[] = [];
  private scheduled = false;
  private stateListeners = new Set<(s: ConnState) => void>();
  private watchdog: ReturnType<typeof setInterval>;
  private onMsg = (msg: any, buffers: any[]) => this.receive(msg, buffers || []);
  private callbacks = { shell: { reply: (msg: any) => { if (isStaleChannelReply(msg)) this.markStale(); } } };

  constructor(private model: WidgetModel) {
    model.on("msg:custom", this.onMsg);
    this.info = model.get("info") || {};
    this.watchdog = setInterval(() => this.checkWaiting(), 500);
    this.hello();
  }

  get usesPullTransport(): boolean {
    return this.pull;
  }

  /** One frame at a time, each a round trip of the notebook's widget link (Kaggle). */
  get usesExchange(): boolean {
    return this.exchange;
  }

  hello(takeover = false) {
    // "focused": the user is looking at this view, so it may take the session
    // from another view; a background tab's view only claims a free session.
    const focused = typeof document !== "undefined" && document.visibilityState === "visible" && document.hasFocus();
    if (this.state === "connecting") this.helloAt = Date.now();
    this.send({ k: takeover ? "takeover" : "hello", view: this.view, focused });
  }

  dispose() {
    clearInterval(this.watchdog);
    clearInterval(this.pullTimer);
    this.pullTimer = undefined;
    this.model.off("msg:custom", this.onMsg);
    for (const p of this.pending.values()) p.reject(new Error("view closed"));
    this.pending.clear();
  }

  onState(cb: (s: ConnState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  private setState(s: ConnState) {
    if (s === this.state) return;
    this.state = s;
    for (const cb of this.stateListeners) cb(s);
  }

  /** Subscribe to a runtime event (e.g. "term.data"). Returns an unsubscribe function. */
  on(event: string, h: Handler): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(h);
    return () => set!.delete(h);
  }

  request<T = any>(m: string, p: any = {}, att?: Uint8Array, timeoutMs = 120_000): Promise<Reply<T>> {
    const id = `f:${++this.next}`;
    return new Promise<Reply<T>>((resolve, reject) => {
      const entry: Pending = { resolve, reject, sent: Date.now(), m, long: timeoutMs > 120_000 };
      entry.timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new RpcError({ code: "timeout", message: `${m} did not answer in ${Math.round(timeoutMs / 1000)}s` }));
      }, timeoutMs);
      this.pending.set(id, entry);
      this.enqueue({ msg: { t: "req", id, m, p }, att });
    });
  }

  /** Request returning only the result value. */
  async call<T = any>(m: string, p: any = {}, att?: Uint8Array, timeoutMs?: number): Promise<T> {
    return (await this.request<T>(m, p, att, timeoutMs)).r;
  }

  note(m: string, p: any = {}, att?: Uint8Array) {
    if (!this.noteAt) this.noteAt = Date.now();
    this.enqueue({ msg: { t: "note", m, p }, att });
  }

  control(k: "restart" | "close") {
    this.send({ k, view: this.view });
  }

  private send(content: any, buffers?: ArrayBuffer[]) {
    if (this.state === "stale") return;
    try {
      this.model.send(content, this.callbacks, buffers);
      this.sentAt = Date.now();
    } catch {
      // The host has discarded this widget's comm (JupyterLab throws "Cannot
      // send"): its kernel restarted or shut down, and the runtime went with
      // it. Report that instead of failing in whatever timer or click sent.
      this.lose("closed", { code: "unavailable", message: "The notebook kernel no longer serves this view.", hint: "Run kernelstudio.launch() again." });
    }
  }

  /** The kernel refused a message from this page: nothing sent from here can
   * reach it again. Fail what is pending and stop sending. */
  private markStale() {
    if (this.state !== "stale") this.lose("stale", { code: "kernel_restarted", message: KERNEL_RESTARTED });
  }

  /** Nothing sent from this view can arrive any more: fail what is waiting. */
  private lose(state: "stale" | "closed", e: ErrorBody) {
    this.setState(state);
    this.queue = [];
    this.inFlight = 0;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new RpcError(e));
    }
    this.pending.clear();
  }

  private enqueue(o: Outgoing) {
    this.queue.push(o);
    if (!this.scheduled) {
      this.scheduled = true;
      // One comm message per event-loop turn: bursts (paste, many acks)
      // coalesce, while a lone keystroke is not held back for a frame.
      queueMicrotask(() => this.flush());
    }
  }

  private flush() {
    this.scheduled = false;
    if (this.exchange) this.exchangeNow();
    else this.sendQueue();
  }

  /**
   * Exchange mode: send the next frame, unless one is in flight. Everything
   * queued goes in one frame, so what was typed during a round trip costs one
   * more, not one each. With nothing queued, an empty frame asks for output:
   * when the kernel said some is waiting, while a request is unanswered, and,
   * until a wake-up has shown that the kernel can say so, for ten seconds
   * after the last request. A hidden page asks for nothing.
   */
  private exchangeNow() {
    const now = Date.now();
    if (this.inFlight && now - this.inFlight <= PULL_TIMEOUT_MS) return;
    if (this.queue.length) {
      this.inFlight = now;
      this.woken = false; // the reply carries what is waiting
      this.sendQueue();
    } else if (!document.hidden && (this.woken || this.pending.size > 0 || (!this.pushes && now - this.lastRequest < PULL_TIMEOUT_MS))) {
      this.inFlight = now;
      const woken = this.woken;
      this.woken = false;
      this.send(woken ? { k: "pull", view: this.view, woken: true } : { k: "pull", view: this.view });
    }
  }

  private sendQueue() {
    if (!this.queue.length) return;
    const msgs: any[] = [];
    const buffers: ArrayBuffer[] = [];
    // What gathers during a round trip stays within what one frame may hold.
    for (const o of this.queue.splice(0, this.exchange ? MAX_EXCHANGE_MSGS : this.queue.length)) {
      const m = { ...o.msg };
      if (o.att && o.att.byteLength) {
        m.a = buffers.length;
        buffers.push(o.att.slice().buffer as ArrayBuffer);
      }
      msgs.push(m);
    }
    this.lastRequest = Date.now();
    this.send({ k: "batch", view: this.view, msgs }, buffers);
  }

  private receive(msg: any, buffers: any[]) {
    if (!msg || typeof msg !== "object" || this.state === "stale") return;
    if (msg.k === "wake") {
      // Kaggle's transport: the kernel has output and no frame to send it with.
      if (this.exchange) {
        this.woken = this.pushes = true;
        this.exchangeNow();
      }
      return;
    }
    this.noteAt = 0;
    if (msg.k === "welcome") {
      if (msg.view === this.view) {
        this.helloAt = 0;
        this.info = msg.info || this.info;
        this.pull = msg.pull === true;
        this.exchange = this.pull && msg.exchange === true;
        this.presentMs = typeof msg.present_ms === "number" && msg.present_ms > 0 ? msg.present_ms : 0;
        this.inFlight = 0;
        this.pullSent = 0;
        if (this.pull && !this.pullTimer) this.pullTimer = setInterval(() => this.checkPull(), PULL_POLL_MS);
        else if (!this.pull && this.pullTimer) {
          clearInterval(this.pullTimer);
          this.pullTimer = undefined;
        }
        this.confirmed = false;
        this.setState(this.info.alive === false ? "closed" : "connected");
        this.emit("session.welcome", this.info, null);
      } else {
        this.setState("inactive");
      }
      return;
    }
    if (msg.k === "inactive") {
      if (msg.view === this.view) this.setState("inactive");
      return;
    }
    if (msg.k !== "batch") return;
    if (msg.view !== this.view) {
      if (msg.view) this.setState("inactive");
      return;
    }
    this.pullSent = 0;
    this.inFlight = 0;
    for (const m of msg.msgs || []) {
      const att = typeof m.a === "number" && buffers[m.a] ? toBytes(buffers[m.a]) : null;
      if (m.t === "res") {
        const p = this.pending.get(m.id);
        if (!p) continue;
        if (!this.confirmed) {
          this.confirmed = true;
          this.send({ k: "received", view: this.view });
        }
        this.pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.ok) p.resolve({ r: m.r, att });
        else p.reject(new RpcError(m.e || { code: "internal", message: "request failed" }));
      } else if (m.t === "evt") {
        if (m.e === "session.closed") this.setState("closed");
        this.emit(m.e, m.p, att);
      }
    }
    if (this.state === "waiting" || this.state === "connecting" || this.state === "unresponsive") this.setState("connected");
    // What waited behind the frame that just returned goes now; an idle link
    // is asked for output by the poll timer.
    if (this.exchange && (this.queue.length || this.woken)) this.exchangeNow();
  }

  private emit(e: string, p: any, att: Uint8Array | null) {
    const set = this.handlers.get(e);
    if (set) for (const h of set) {
      try {
        h(p, att);
      } catch (err) {
        console.error("[kernelstudio]", e, err);
      }
    }
    const any = this.handlers.get("*");
    if (any) for (const h of any) h({ e, p }, att);
  }

  /** Requests stuck for a while usually mean a notebook cell is running; stuck
   * for much longer, the kernel may also have gone away. */
  private checkWaiting() {
    const now = Date.now();
    if (this.helloAt && (this.state === "connecting" || this.state === "unresponsive")) {
      if (now - this.helloAt > UNRESPONSIVE_AFTER_MS) this.setState("unresponsive");
      return;
    }
    if (this.state !== "connected" && this.state !== "waiting" && this.state !== "unresponsive") return;
    // Input went out and nothing came back: ask once, so a dead channel shows.
    if (this.noteAt && !this.probing && now - this.noteAt > PROBE_AFTER_MS) {
      this.noteAt = 0;
      this.probing = true;
      this.request("session.ping", {}, undefined, 4 * UNRESPONSIVE_AFTER_MS).catch(() => {}).finally(() => (this.probing = false));
    }
    let oldest = Infinity;
    for (const p of this.pending.values()) if (!p.long) oldest = Math.min(oldest, p.sent);
    const age = now - oldest;
    this.setState(age > UNRESPONSIVE_AFTER_MS ? "unresponsive" : age > WAITING_AFTER_MS ? "waiting" : "connected");
    this.checkPresent(now);
  }

  /**
   * The kernel's side sends periodic resource samples only while it hears
   * from a page: a closed or hidden one must not keep the kernel looking
   * active to the notebook server. A page that is on screen and has had
   * nothing else to send says so.
   */
  private checkPresent(now: number) {
    if (this.presentMs && this.state === "connected" && !document.hidden && now - this.sentAt >= this.presentMs) {
      this.send({ k: "present", view: this.view });
    }
  }

  private checkPull() {
    const now = Date.now();
    if (this.exchange) {
      // Output that arrived while the page was hidden is fetched once.
      if (document.hidden) this.wasHidden = true;
      else if (this.wasHidden) {
        this.wasHidden = false;
        this.woken = true;
      }
      this.exchangeNow();
      return;
    }
    // Some hosted widget managers only deliver runtime events during a live
    // callback. Poll frequently while active, but keep one pull in flight and
    // stop as soon as the view is hidden or has been idle for ten seconds.
    if (!this.pull || document.hidden || (this.pullSent && now - this.pullSent <= PULL_TIMEOUT_MS)
        || (this.pending.size === 0 && now - this.lastRequest >= PULL_TIMEOUT_MS)) return;
    this.pullSent = now;
    this.send({ k: "pull", view: this.view });
  }
}

export function errorText(e: unknown): string {
  if (e instanceof RpcError) return e.hint ? `${e.message}\n${e.hint}` : e.message;
  if (e instanceof Error) return e.message;
  return String(e);
}
