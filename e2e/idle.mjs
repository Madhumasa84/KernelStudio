// An idle IDE must not keep its kernel looking active.
//
// A Jupyter server can stop kernels that have been idle for a while
// (MappingKernelManager.cull_idle_timeout), and JupyterHub's idle culler
// stops whole servers by the activity they report. Both count a kernel's
// last output.
// The IDE's resource samples are output every few seconds, so the kernel's
// side forwards them only while it hears from a page (PERIODIC_EVENTS in
// python/kernelstudio/_widget.py), and a page that is on screen says so.
//
//   JUPYTER_URL=http://127.0.0.1:8899 JUPYTER_TOKEN=... CHROMIUM=/path/to/chromium \
//   OUT=out node idle.mjs
//
// The suite reads the page's kernel connection and what the server itself
// records (last_activity in /api/kernels):
//   * page on screen: samples keep arriving, with nothing typed;
//   * page hidden: no sample, no message from the page, and the kernel's
//     last activity stops moving;
//   * page shown again: samples resume, and the page asks for the ones it
//     missed;
//   * page closed: the kernel's last activity stops moving for good.
// Headless browsers have no hidden tabs, so "hidden" is what the page is
// told (document.hidden). To keep the run short, the launch cell shortens
// the 120 s after which the kernel's side gives up on a silent page.
//
// The Jupyter server must run in a workspace made by scripts/e2e-workspace.sh.

import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook } from "./host.mjs";

const OUT = process.env.OUT ?? "out";
const AWAY_S = 6;
mkdirSync(OUT, { recursive: true });

const results = { started: new Date().toISOString(), away_after_s: AWAY_S, checks: [] };
const check = (name, ok, detail = "") => {
  results.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const api = (p, init) => fetch(`${URL}${p}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
const kernel = async () => (await (await api("/api/kernels")).json())[0];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const LAUNCH = `import kernelstudio
import kernelstudio._widget as relay

relay.AWAY_AFTER = ${AWAY_S}  # test only: 120 s in the product
studio = kernelstudio.launch(height=760)`;

for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
{
  const nb = await (await api("/api/contents/demo.ipynb?content=1")).json();
  for (const c of nb.content.cells) if (c.cell_type === "code") Object.assign(c, { outputs: [], execution_count: null });
  nb.content.cells[0].source = LAUNCH;
  await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb.content }) });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
const errors = [];
page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
page.on("pageerror", (e) => { if (!hostError(String(e))) errors.push(String(e)); });

// What travels on the page's kernel connection.
const seen = { samples: 0, lastSample: 0, present: 0, subscribes: 0, fromPage: 0 };
const text = (frame) => (typeof frame.payload === "string" ? frame.payload : frame.payload.toString("latin1"));
page.on("websocket", (ws) => {
  if (!/\/api\/kernels\/[^/]+\/channels/.test(ws.url())) return;
  ws.on("framereceived", (f) => {
    if (!text(f).includes('"res.sample"')) return;
    seen.samples += 1;
    seen.lastSample = Date.now();
  });
  ws.on("framesent", (f) => {
    const t = text(f);
    seen.fromPage += 1;
    if (t.includes('"k":"present"')) seen.present += 1;
    if (t.includes('"res.subscribe"')) seen.subscribes += 1;
  });
});
const hide = (hidden) => page.evaluate((hidden) => {
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
  document.dispatchEvent(new Event("visibilitychange"));
}, hidden);

try {
  await openNotebook(page);
  await kernelIdle(page);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
  const ide = page.locator(".ks-root");
  await ide.locator(".ks-status.conn-connected").waitFor({ timeout: 90000 });
  // With a Python file open, which starts an installed language server: it
  // must be as quiet as the rest.
  await ide.locator(".ks-tree").getByText("project", { exact: true }).first().click();
  await ide.locator(".ks-tree").getByText("train.py", { exact: true }).first().click();
  await ide.locator(".ks-cm-host .cm-content").waitFor({ timeout: 30000 });
  // The dashboard asks for a sample every 2 s (the status bar alone: 10 s).
  // The runtime takes that up after the interval it is in.
  await ide.locator('.ks-activity button[aria-label="Resources"]').click();
  await ide.locator(".ks-resources").waitFor({ timeout: 30000 });
  for (let last = 0, t0 = Date.now(); ; await sleep(100)) {
    if (seen.lastSample !== last && seen.lastSample - last < 3000) break;
    last = seen.lastSample;
    if (Date.now() - t0 > 40000) throw new Error("resource samples never came every 2 s");
  }

  // ------------------------------------------------------------ on screen
  // Twice the time after which a silent page is given up on, nothing typed.
  let before = { ...seen };
  await sleep(2 * AWAY_S * 1000);
  const age = Date.now() - seen.lastSample;
  check("Page on screen: resource samples keep arriving with nothing typed", seen.samples - before.samples >= 4 && age < 4000,
    `${seen.samples - before.samples} samples in ${2 * AWAY_S} s, the last ${age} ms ago; the page said it was there ${seen.present - before.present} times`);

  // ------------------------------------------------------------ hidden
  await hide(true);
  await sleep((AWAY_S + 6) * 1000);
  before = { ...seen };
  let k0 = await kernel();
  await sleep(10000);
  let k1 = await kernel();
  check("Page hidden: no resource samples", seen.samples === before.samples, `${seen.samples - before.samples} in 10 s`);
  check("Page hidden: the page sends nothing", seen.fromPage === before.fromPage, `${seen.fromPage - before.fromPage} messages in 10 s`);
  check("Page hidden: the kernel's last activity stops moving", k1.last_activity === k0.last_activity && k1.execution_state === "idle",
    `${k0.last_activity} then ${k1.last_activity}, ${k1.execution_state}, ${k1.connections} connection(s)`);

  // ------------------------------------------------------------ shown again
  before = { ...seen };
  await hide(false);
  await sleep(5000);
  check("Page shown again: samples resume", seen.samples > before.samples, `${seen.samples - before.samples} in 5 s`);
  check("Page shown again: it asks for the samples it missed", seen.subscribes > before.subscribes);
  await ide.screenshot({ path: `${OUT}/idle.png` });
  const shown = errors.filter((e) => !/favicon|Failed to load resource/.test(e));
  check("No errors in the browser console", shown.length === 0, shown.slice(0, 3).join(" | "));

  // ------------------------------------------------------------ closed
  await page.close();
  await sleep((AWAY_S + 6) * 1000);
  k0 = await kernel();
  await sleep(10000);
  k1 = await kernel();
  check("Page closed: the kernel's last activity stops moving", k1.last_activity === k0.last_activity && k1.execution_state === "idle" && k1.connections === 0,
    `${k0.last_activity} then ${k1.last_activity}, ${k1.execution_state}, ${k1.connections} connection(s)`);
} catch (e) {
  results.checks.push({ name: "Run completed", ok: false, detail: String(e?.stack ?? e) });
  console.log(`FAIL  Run completed — ${e?.stack ?? e}`);
  await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => {});
} finally {
  await browser.close();
  results.finished = new Date().toISOString();
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  const failed = results.checks.filter((c) => !c.ok);
  console.log(`\n${results.checks.length - failed.length}/${results.checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
