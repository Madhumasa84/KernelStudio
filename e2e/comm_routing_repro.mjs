// Minimal reproduction of the ipykernel 7.4 busy-cell comm stall, without
// KernelStudio. A plain anywidget echoes each browser message from its
// on_msg handler. Mode "background" adds a thread that also sends a widget
// message every 250 ms, as any streaming widget does. Mode "background-ctx"
// sends those from a copy of the context of the last browser message.
//
//   JUPYTER_TOKEN=... [JUPYTER_URL=http://127.0.0.1:8899] [MODES=handler,background,background-ctx] node comm_routing_repro.mjs
//
// Prints one JSON line per mode with echo latencies while idle and while a
// cell sleeps. Needs anywidget in the kernel. Uses repro.ipynb in the root.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";

const URL_ = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN;
const MODES = (process.env.MODES ?? "handler,background,background-ctx").split(",");
const BUSY_S = Number(process.env.BUSY_S ?? 8);
const N = Number(process.env.N ?? 10);
assert.equal(new URL(URL_).hostname, "127.0.0.1");

const api = async (path, method = "GET", data) => {
  const r = await fetch(`${URL_}/api/${path}`, { method, headers: { Authorization: `token ${TOKEN}` }, body: data ? JSON.stringify(data) : undefined });
  assert(r.ok, `${method} ${path}: ${r.status}`);
  return r.status === 204 ? null : r.json();
};

const WIDGET = String.raw`
import contextvars, json, threading, time
import anywidget, ipykernel, jupyterlab_widgets

class Echo(anywidget.AnyWidget):
    _esm = """
    export default { render({ model, el }) {
      const sent = new Map();
      window.__echo = []; window.__ticks = 0; let n = 0;
      model.on("msg:custom", (m) => {
        if (m.tick !== undefined) { window.__ticks++; return; }
        const t0 = sent.get(m.echo);
        if (t0 !== undefined) { sent.delete(m.echo); window.__echo.push(performance.now() - t0); }
      });
      window.__ping = () => { const id = ++n; sent.set(id, performance.now()); model.send({ ping: id }); };
      el.textContent = "echo widget ready";
    } };
    """

def make(mode):
    w = Echo()
    last = {"ctx": None}
    def on_msg(_w, content, _buffers):
        if "ping" in content:
            last["ctx"] = contextvars.copy_context()
            w.send({"echo": content["ping"]})
    w.on_msg(on_msg)
    if mode != "handler":
        def tick():
            i = 0
            while True:
                time.sleep(0.25)
                i += 1
                ctx = last["ctx"] if mode == "background-ctx" else None
                if ctx is not None:
                    ctx.copy().run(w.send, {"tick": i})
                else:
                    w.send({"tick": i})
        threading.Thread(target=tick, daemon=True).start()
    return w

print("VERSIONS", json.dumps({"ipykernel": ipykernel.__version__, "anywidget": anywidget.__version__,
      "jupyterlab_widgets": jupyterlab_widgets.__version__}))
`;

const stats = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]) : null);
  return { n: s.length, p50: q(0.5), p95: q(0.95), max: s.length ? Math.round(s[s.length - 1]) : null };
};

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
try {
  for (const mode of MODES) {
    for (const s of await api("sessions")) await api(`sessions/${s.id}`, "DELETE");
    const code = (id, src) => ({ cell_type: "code", id, metadata: {}, outputs: [], execution_count: null, source: [src] });
    await api("contents/repro.ipynb", "PUT", { type: "notebook", format: "json", content: {
      nbformat: 4, nbformat_minor: 5,
      metadata: { kernelspec: { name: "python3", display_name: "Python 3 (ipykernel)", language: "python" } },
      cells: [code("widget", `${WIDGET}\nmake(${JSON.stringify(mode)})`),
              code("busy", `import time; print('BUSY', flush=True); time.sleep(${BUSY_S}); print('FREE')`)],
    } });
    const page = await (await browser.newContext({ viewport: { width: 1300, height: 900 } })).newPage();
    const idle = () => page.waitForFunction(() => /\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent ?? ""), null, { timeout: 90000 });
    const run = async (i) => {
      await page.locator(".jp-Notebook .jp-Cell").nth(i).locator(".jp-InputArea .cm-content").first().click();
      await page.keyboard.press("Control+Enter");
    };
    await page.goto(`${URL_}/lab/tree/repro.ipynb?token=${TOKEN}`);
    await idle();
    await run(0);
    await page.getByText("echo widget ready").waitFor({ timeout: 60000 });
    await idle();
    const versions = JSON.parse((await page.getByText(/^VERSIONS /).first().textContent()).slice(9));
    const pings = async () => {
      const before = await page.evaluate(() => window.__echo.length);
      for (let i = 0; i < N; i++) {
        await page.evaluate(() => window.__ping());
        await page.waitForTimeout(300);
      }
      await page.waitForFunction((k) => window.__echo.length >= k, before + N, { timeout: (BUSY_S + 30) * 1000 });
      return page.evaluate((b) => window.__echo.slice(b), before);
    };
    const idleLat = await pings();
    await run(1);
    await page.locator(".jp-OutputArea-output").filter({ hasText: "BUSY" }).waitFor();
    // A user starts a cell, then interacts a moment later. Within that second
    // the background thread (if any) sends while the busy cell is the latest
    // shell request.
    await page.waitForTimeout(1000);
    const busyLat = await pings();
    const stillBusy = (await page.locator(".jp-OutputArea-output").filter({ hasText: "FREE" }).count()) === 0;
    await page.locator(".jp-OutputArea-output").filter({ hasText: "FREE" }).waitFor({ timeout: (BUSY_S + 30) * 1000 });
    const ticks = await page.evaluate(() => window.__ticks);
    console.log(JSON.stringify({ mode, ...versions, busy_cell_s: BUSY_S, idle_ms: stats(idleLat), busy_ms: stats(busyLat), busy_samples: busyLat.map(Math.round), cell_still_busy_after_pings: stillBusy, ticks }));
    await page.context().close();
  }
} finally {
  await browser.close();
}
