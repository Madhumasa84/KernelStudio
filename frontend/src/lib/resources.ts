// One resource subscription per view. The runtime samples only while
// subscribed; the dashboard asks for a faster interval while it is open and
// the status bar is satisfied with a slow one.

import { create } from "zustand";
import { rpc } from "./store";

interface ResState {
  history: any[];
  latest: any | null;
  cgroup: any | null;
}

export const useRes = create<ResState>(() => ({ history: [], latest: null, cgroup: null }));
const MAX = 300;
const SLOW = 10_000;
const FAST = 2_000;
let fastUsers = 0;
let current = 0;
/** When the last sample or history arrived. */
let receivedAt = 0;

async function apply() {
  const want = fastUsers > 0 ? FAST : SLOW;
  if (want === current) return;
  current = want;
  try {
    const r = await rpc().call("res.subscribe", { interval_ms: want });
    receivedAt = Date.now();
    useRes.setState({ history: (r.history ?? []).slice(-MAX), latest: r.history?.[r.history.length - 1] ?? null, cgroup: r.cgroup });
  } catch {
    current = 0;
  }
}

let wired: object | null = null;
let watching = false;

/** (Re)subscribe after a welcome; the event handler is added once per transport. */
export function startResources() {
  current = 0;
  const t = rpc();
  if (wired !== t) {
    wired = t;
    t.on("res.sample", (p) => {
      receivedAt = Date.now();
      useRes.setState((s) => ({ latest: p, history: [...s.history.slice(-(MAX - 1)), p] }));
    });
  }
  if (!watching) {
    watching = true;
    // No samples reach a page that stays hidden (see checkPresent in
    // transport.ts). The runtime kept them: when the page is shown again
    // and has missed some, ask for the history.
    document.addEventListener("visibilitychange", () => {
      if (document.hidden || !current || Date.now() - receivedAt < 2.5 * current) return;
      current = 0;
      void apply();
    });
  }
  void apply();
}

export function wantFast(on: boolean) {
  fastUsers += on ? 1 : -1;
  void apply();
}
