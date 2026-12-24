// Terminal responsiveness in JupyterLab: keystroke echo latency while the
// kernel is idle and while another notebook cell is busy. Each sample types a
// unique marker into the IDE terminal and times, inside the page, from the
// keydown of its last character to the marker appearing in the terminal DOM.
// Samples are sequential, so a stalled keystroke shows up as one long sample
// rather than being hidden by later ones.
//
// Run against a fresh scripts/e2e-workspace.sh fixture on 127.0.0.1:
//
//   JUPYTER_TOKEN=... [JUPYTER_URL=http://127.0.0.1:8899] [N=40] [BUSY_S=30] \
//   [IDLE_P95_MS=200] [BUSY_P95_MS=500] [MAX_MS=2000] [OUT=dir] node responsiveness.mjs
//
// Fails (exit 1) when idle p95, busy p95 or the worst sample exceed the
// targets. Prints one JSON line with p50/p95/p99/max for both phases and the
// kernel's ipykernel, jupyterlab_widgets and anywidget versions.
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";

const URL_ = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN;
const N = Number(process.env.N ?? 40);
const BUSY_S = Number(process.env.BUSY_S ?? 30);
const TARGET = {
  idle_p95: Number(process.env.IDLE_P95_MS ?? 200),
  busy_p95: Number(process.env.BUSY_P95_MS ?? 500),
  max: Number(process.env.MAX_MS ?? 2000),
};
assert.equal(new URL(URL_).hostname, "127.0.0.1");

const api = async (path, method = "GET", data) => {
  const r = await fetch(`${URL_}/api/${path}`, { method, headers: { Authorization: `token ${TOKEN}` }, body: data ? JSON.stringify(data) : undefined });
  assert(r.ok, `${method} ${path}: ${r.status}`);
  return r.status === 204 ? null : r.json();
};

export function stats(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => (s.length ? Math.round(s[Math.min(s.length - 1, Math.ceil(s.length * p) - 1)]) : null);
  return { n: s.length, p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s.length ? Math.round(s[s.length - 1]) : null };
}

for (const s of await api("sessions")) await api(`sessions/${s.id}`, "DELETE");
const nb = (await api("contents/demo.ipynb")).content;
assert.equal(nb.cells[0].id, "launch");
const cellOf = (id, src) => ({ ...nb.cells[1], id, outputs: [], execution_count: null, source: [src] });
nb.cells = [
  nb.cells[0],
  cellOf("versions", "import json, ipykernel, anywidget, jupyterlab_widgets\nprint('VERSIONS', json.dumps({'kernelstudio': kernelstudio.__version__, 'kernelstudio_installed': 'site-packages' in kernelstudio.__file__, 'ipykernel': ipykernel.__version__, 'anywidget': anywidget.__version__, 'jupyterlab_widgets': jupyterlab_widgets.__version__}))"),
  cellOf("busy", `import time; print('BUSY', flush=True); time.sleep(${BUSY_S}); print('FREE')`),
];
await api("contents/demo.ipynb", "PUT", { type: "notebook", format: "json", content: nb });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
let result;
try {
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.name));
  const cell = (i) => page.locator(".jp-Notebook .jp-Cell").nth(i);
  const run = async (i) => {
    await cell(i).locator(".jp-InputArea .cm-content").first().click();
    await page.keyboard.press("Control+Enter");
  };
  const output = (i, text) => cell(i).locator(".jp-OutputArea-output").filter({ hasText: text });
  await page.goto(`${URL_}/lab/tree/demo.ipynb?token=${TOKEN}`);
  await page.waitForFunction(() => /\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent ?? ""), null, { timeout: 90000 });
  await run(0);
  const root = page.locator(".ks-root").first();
  await root.locator(".conn-connected").waitFor({ timeout: 60000 });
  await run(1);
  await output(1, "VERSIONS").waitFor({ timeout: 60000 });
  const versions = JSON.parse((await output(1, "VERSIONS").textContent()).trim().slice(9));
  await root.getByRole("button", { name: "New terminal" }).first().click();
  const input = root.locator(".ks-term-pane .xterm-helper-textarea").first();
  await input.waitFor();
  await page.waitForFunction(() => /\$\s*$/.test(document.querySelector(".ks-term-pane .xterm-rows")?.textContent.trimEnd() + " "), null, { timeout: 30000 });
  await page.waitForTimeout(1000);
  await page.evaluate(() => {
    const rows = document.querySelector(".ks-term-pane .xterm-rows");
    const s = (window.__ks = { token: null, last: "", t0: 0, done: [] });
    document.addEventListener("keydown", (e) => {
      if (s.token && e.key === s.last) s.t0 = performance.now();
    }, true);
    new MutationObserver(() => {
      if (s.token && s.t0 && rows.textContent.includes(s.token)) {
        s.done.push(performance.now() - s.t0);
        s.token = null;
      }
    }).observe(rows, { childList: true, subtree: true, characterData: true });
  });
  let seq = 0;
  // One sample: a unique marker such as "#q7k", typed after a short pause.
  async function sample(timeout) {
    const token = "#q" + (seq++).toString(36).padStart(2, "0");
    if (seq % 12 === 0) {
      await page.keyboard.press("Control+u");
      await page.waitForTimeout(300);
    }
    await page.evaluate((t) => Object.assign(window.__ks, { token: t, last: t.at(-1), t0: 0 }), token);
    await input.focus();
    await page.keyboard.type(token);
    await page.waitForFunction(() => window.__ks.token === null, null, { timeout }).catch(() => {});
    const lat = await page.evaluate(() => (window.__ks.token === null ? window.__ks.done.at(-1) : null));
    await page.waitForTimeout(150);
    return lat;
  }
  const idleLat = [];
  for (let i = 0; i < N; i++) idleLat.push(await sample(10000));
  await page.keyboard.press("Control+u");
  await run(2);
  await output(2, "BUSY").waitFor({ timeout: 30000 });
  const busyLat = [];
  const busyStart = Date.now();
  // Stop sampling well before the cell ends, so every sample saw a busy kernel.
  while (busyLat.length < N && Date.now() - busyStart < (BUSY_S - 5) * 1000) {
    busyLat.push(await sample((BUSY_S + 30) * 1000));
  }
  const busyDuringCell = (await output(2, "FREE").count()) === 0;
  await output(2, "FREE").waitFor({ timeout: (BUSY_S + 60) * 1000 });
  await page.keyboard.press("Control+u");
  if (process.env.OUT) {
    mkdirSync(process.env.OUT, { recursive: true });
    await root.screenshot({ path: `${process.env.OUT}/responsiveness.png` });
  }
  const missing = [...idleLat, ...busyLat].filter((x) => x === null).length;
  const idle = stats(idleLat.filter((x) => x !== null));
  const busy = stats(busyLat.filter((x) => x !== null));
  const failures = [];
  if (missing) failures.push(`${missing} keystrokes never echoed`);
  if (idle.p95 > TARGET.idle_p95) failures.push(`idle p95 ${idle.p95} ms > ${TARGET.idle_p95} ms`);
  if (busy.p95 > TARGET.busy_p95) failures.push(`busy p95 ${busy.p95} ms > ${TARGET.busy_p95} ms`);
  if (Math.max(idle.max, busy.max) > TARGET.max) failures.push(`worst sample ${Math.max(idle.max, busy.max)} ms > ${TARGET.max} ms`);
  if (!busyDuringCell) failures.push("busy samples overlapped the end of the busy cell");
  if (errors.length) failures.push(`page errors: ${errors.join(", ")}`);
  result = { ...versions, busy_cell_s: BUSY_S, idle_ms: idle, busy_ms: busy, idle_samples: idleLat.map((x) => (x === null ? null : Math.round(x))), busy_samples: busyLat.map((x) => (x === null ? null : Math.round(x))), targets_ms: TARGET, failures };
  if (process.env.OUT) writeFileSync(`${process.env.OUT}/responsiveness.json`, JSON.stringify(result, null, 1));
} finally {
  await browser.close();
}
console.log(JSON.stringify({ ...result, idle_samples: undefined, busy_samples: undefined }));
if (result.failures.length) {
  console.error("FAILED: " + result.failures.join("; "));
  process.exit(1);
}
