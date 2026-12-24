// Control: does a plain ipywidgets slider still sync browser -> kernel after a
// kernel restart? RESTART=rest (server REST API) or RESTART=menu (Lab menu).
import { chromium } from "<repo>/e2e/node_modules/playwright-core/index.mjs";

const URL = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN;
const HOW = process.env.RESTART ?? "rest";
const api = (p, init = {}) => fetch(URL + p, { ...init, headers: { Authorization: `token ${TOKEN}` } });
for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
const nb = (await (await api("/api/contents/demo.ipynb?content=1")).json()).content;
const cell = (id, source) => ({ ...nb.cells[0], id, source, outputs: [], execution_count: null });
nb.cells = [
  cell("make", "import ipywidgets as w, os\ns = w.IntSlider()\ndisplay(s)\nprint('RAN', os.getpid(), flush=True)"),
  cell("read", "print('VAL', s.value, os.getpid(), flush=True)"),
];
await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb }) });

const browser = await chromium.launch({ executablePath: "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const cells = page.locator(".jp-Notebook .jp-Cell");
const out = (i) => cells.nth(i).locator(".jp-OutputArea").textContent().catch(() => "");
async function run(i, re, prev = "") {
  await cells.nth(i).locator(".cm-content").click();
  await page.keyboard.press("Shift+Enter");
  const t = Date.now();
  while (Date.now() - t < 60000) {
    const m = (await out(i)).match(re);
    if (m && m[0] !== prev) return m[0];
    await page.waitForTimeout(100);
  }
  throw new Error(`cell ${i} gave no new ${re}`);
}
async function nudge() {
  const handle = cells.nth(0).locator(".noUi-handle, .ui-slider-handle, [role=slider]").first();
  await handle.focus();
  for (let k = 0; k < 3; k++) await page.keyboard.press("ArrowRight");
  await page.waitForTimeout(1500);
}
const res = { restart: HOW };
try {
  await page.goto(`${URL}/lab/tree/demo.ipynb?token=${TOKEN}`);
  await page.waitForFunction(() => /\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent ?? ""), null, { timeout: 90000 });
  const first = await run(0, /RAN \d+/);
  await nudge();
  res.before_restart = await run(1, /VAL \d+ \d+/);
  if (HOW === "rest") {
    const [session] = await (await api("/api/sessions")).json();
    res.http = (await api(`/api/kernels/${session.kernel.id}/restart`, { method: "POST" })).status;
    await page.waitForTimeout(3000);
  } else {
    await page.locator(".lm-MenuBar-itemLabel").filter({ hasText: /^Kernel$/ }).click();
    await page.locator(".lm-Menu-itemLabel").filter({ hasText: /^Restart Kernel(…|\.\.\.)?$/ }).first().click();
    await page.locator(".jp-Dialog .jp-mod-accept").click({ timeout: 10000 });
    await page.waitForTimeout(3000);
  }
  await run(0, /RAN \d+/, first);
  await nudge();
  res.after_restart = await run(1, /VAL \d+ \d+/, res.before_restart);
  res.slider_syncs_after_restart = !/^VAL 0 /.test(res.after_restart);
} catch (e) {
  res.failure = String(e).split("\n")[0];
}
console.log(JSON.stringify(res));
await browser.close();
