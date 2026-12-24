// Browser-side keystroke echo latency in a running JupyterLab: time from the
// keydown event to the echoed character appearing in the terminal's DOM,
// measured inside the page (no test-harness polling).
//
//   JUPYTER_TOKEN=... [JUPYTER_URL=http://127.0.0.1:8899] [NOTEBOOK=demo.ipynb] [CHROMIUM=path] node latency.mjs
//
// The notebook's first cell must launch KernelStudio. Shuts down the
// server's running kernels first, like jupyter.mjs.
import { chromium } from "playwright-core";

const URL = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN;
const NOTEBOOK = process.env.NOTEBOOK ?? "demo.ipynb";
const CHROME = process.env.CHROMIUM ?? "/snap/bin/chromium";
const N = Number(process.env.N ?? 20);

const api = (p, init) => fetch(`${URL}${p}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });

const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--disable-gpu"] });
try {
  const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
  await page.goto(`${URL}/lab/tree/${NOTEBOOK}?token=${TOKEN}`);
  await page.locator(".jp-Notebook .jp-Cell").first().waitFor({ timeout: 60000 });
  await page.waitForTimeout(2500);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Shift+Enter");
  await page.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
  await page.locator(".ks-root").getByRole("button", { name: "New terminal" }).first().click();
  const input = page.locator(".ks-term-pane .xterm-helper-textarea").first();
  await input.waitFor();
  await page.waitForTimeout(2000);
  await input.focus();
  await page.evaluate(() => {
    window.__lat = [];
    let t0 = 0;
    let want = null;
    document.addEventListener("keydown", (e) => {
      if (e.key.length === 1) {
        t0 = performance.now();
        want = e.key;
      }
    }, true);
    const rows = document.querySelector(".ks-term-pane .xterm-rows");
    new MutationObserver(() => {
      if (want && rows.textContent.includes("#" + want)) {
        window.__lat.push(performance.now() - t0);
        want = null;
      }
    }).observe(rows, { childList: true, subtree: true, characterData: true });
  });
  for (let i = 0; i < N; i++) {
    await page.keyboard.type("#");
    await page.waitForTimeout(100);
    await page.keyboard.type(String.fromCharCode(97 + (i % 26)));
    await page.waitForTimeout(250);
  }
  await page.keyboard.press("Control+u");
  const lat = (await page.evaluate(() => window.__lat)).sort((a, b) => a - b);
  const at = (q) => Math.round(lat[Math.min(lat.length - 1, Math.floor(lat.length * q))]);
  console.log(JSON.stringify({ n: lat.length, median_ms: at(0.5), p90_ms: at(0.9), max_ms: Math.round(lat[lat.length - 1]) }));
} finally {
  await browser.close();
}
