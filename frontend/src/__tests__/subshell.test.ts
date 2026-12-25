import { describe, expect, it } from "vitest";
import { ownSubshell } from "../lib/subshell";
import type { WidgetModel } from "../lib/transport";

/** The part of JupyterLab's CommHandler (@jupyterlab/services) that the IDE uses. */
class FakeComm {
  subshellId: string | null = null;
  private resolve!: () => void;
  subshellStarted = new Promise<void>((r) => (this.resolve = r));
  constructor(public commsOverSubshells: string | undefined) {}
  /** The kernel answered the create-subshell request. */
  start() {
    this.subshellId = "sub-1";
    this.resolve();
  }
}

let ids = 0;

/** An anywidget model inside a JupyterLab-like widget manager. */
function widget(comm: FakeComm, kernel: any = { info: Promise.resolve({}), supportsSubshells: true }): WidgetModel {
  const id = `comm-${++ids}`;
  return {
    get: (name: string) => (name === "comm_id" ? id : undefined),
    on() {},
    off() {},
    send() {},
    widget_manager: {
      kernel,
      get_model: async (wanted: string) => {
        if (wanted !== id) throw new Error("widget model not found");
        return { comm: { jsServicesComm: comm } };
      },
    },
  };
}

/** What `p` resolved with, or "pending" once queued promise callbacks have run. */
async function outcome(p: Promise<boolean>): Promise<boolean | "pending"> {
  let result: boolean | "pending" = "pending";
  void p.then((v) => (result = v));
  await new Promise((r) => setTimeout(r, 0));
  return result;
}

describe("ownSubshell", () => {
  it("opens a subshell of its own where the host sends widget messages to the main shell", async () => {
    const comm = new FakeComm("disabled"); // JupyterLab 4.7 default
    const opened = ownSubshell(widget(comm));
    expect(await outcome(opened)).toBe("pending");
    expect(comm.commsOverSubshells).toBe("perComm");
    comm.start();
    expect(await outcome(opened)).toBe(true);
  });

  it("leaves a host that already uses a subshell as it is", async () => {
    for (const mode of ["perCommTarget", "perComm"]) {
      const comm = new FakeComm(mode); // JupyterLab 4.4 to 4.6 default, or the user's choice
      expect(await outcome(ownSubshell(widget(comm)))).toBe(false);
      expect(comm.commsOverSubshells).toBe(mode);
    }
  });

  it("does nothing for a kernel without subshells", async () => {
    const comm = new FakeComm("disabled");
    expect(await outcome(ownSubshell(widget(comm, { info: Promise.resolve({}), supportsSubshells: false })))).toBe(false);
    expect(comm.commsOverSubshells).toBe("disabled");
  });

  it("resolves at once on hosts without the API", async () => {
    const bare: WidgetModel = { get: () => undefined, on() {}, off() {}, send() {} }; // Kaggle fallback
    expect(await outcome(ownSubshell(bare))).toBe(false);
    const old = new FakeComm(undefined); // JupyterLab before 4.4
    expect(await outcome(ownSubshell(widget(old)))).toBe(false);
    expect(old.commsOverSubshells).toBeUndefined();
    const other = widget(new FakeComm("disabled")); // a manager whose model has no such comm
    other.widget_manager.get_model = async () => ({});
    expect(await outcome(ownSubshell(other))).toBe(false);
    const missing = widget(new FakeComm("disabled"));
    missing.widget_manager.get_model = async () => {
      throw new Error("widget model not found");
    };
    expect(await outcome(ownSubshell(missing))).toBe(false);
  });

  it("stays pending while the kernel does not answer, and resolves when it does", async () => {
    let answer!: (info: object) => void;
    const comm = new FakeComm("disabled");
    const opened = ownSubshell(widget(comm, { info: new Promise((r) => (answer = r)), supportsSubshells: true }));
    expect(await outcome(opened)).toBe("pending");
    expect(comm.commsOverSubshells).toBe("disabled"); // not before the kernel says what it supports
    answer({});
    expect(await outcome(opened)).toBe("pending");
    comm.start();
    expect(await outcome(opened)).toBe(true);
  });

  it("lets views that render together continue in order", async () => {
    const comm = new FakeComm("disabled");
    const model = widget(comm);
    const order: string[] = [];
    const first = ownSubshell(model).then(() => order.push("first"));
    const second = ownSubshell(model).then(() => order.push("second"));
    await new Promise((r) => setTimeout(r, 0));
    expect(order).toEqual([]);
    comm.start();
    await Promise.all([first, second]);
    expect(order).toEqual(["first", "second"]);
    // A view rendered later starts over, and finds the subshell in place.
    expect(await outcome(ownSubshell(model))).toBe(false);
    expect(comm.commsOverSubshells).toBe("perComm");
  });
});
