// REST kernel restart, then re-run the first cell. MODE=studio|slider|plain
// sets the first cell. Success: the re-run cell produces output within 90 s.
import { chromium } from "<repo>/e2e/node_modules/playwright-core/index.mjs";

const URL = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN;
const MODE = process.env.MODE ?? "plain";
const SRC = {
  "studio-term": "import kernelstudio\nstudio = kernelstudio.launch(height=500)\nimport os; print('RAN', os.getpid(), flush=True)",
  studio: "import kernelstudio\nstudio = kernelstudio.launch(height=500)\nimport os; print('RAN', os.getpid(), flush=True)",
  slider: "import ipywidgets as w\ndisplay(w.IntSlider())\nimport os; print('RAN', os.getpid(), flush=True)",
  plain: "import os; print('RAN', os.getpid(), flush=True)",
}[MODE];
const api = (p, init = {}) => fetch(URL + p, { ...init, headers: { Authorization: `token ${TOKEN}` } });
for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
const nb = (await (await api("/api/contents/demo.ipynb?content=1")).json()).content;
nb.cells = [{ ...nb.cells[0], source: SRC, outputs: [], execution_count: null }];
await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb }) });

const browser = await chromium.launch({ executablePath: "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e).split("\n")[0]));
const status = () => page.locator("#jp-main-statusbar").textContent();
const idle = (timeout) => page.waitForFunction(() => /\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent ?? ""), null, { timeout });
const output = () => page.evaluate(() => (document.querySelector(".jp-Notebook .jp-Cell .jp-OutputArea")?.textContent.match(/RAN \d+/) ?? [""])[0]);
async function runCell(prev) {
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Shift+Enter");
  await page.waitForFunction((p) => { const m = document.querySelector(".jp-Notebook .jp-Cell .jp-OutputArea")?.textContent.match(/RAN \d+/); return m && m[0] !== p; }, prev, { timeout: 90000 });
  return output();
}
const res = { mode: MODE };
try {
  await page.goto(`${URL}/lab/tree/demo.ipynb?token=${TOKEN}`);
  await idle(90000);
  const first = await runCell("");
  res.first_run = first;
  if (MODE === "studio-term") {
    await page.getByRole("button", { name: /New terminal/ }).first().click();
    await page.waitForFunction(() => /demo:/.test(document.querySelector(".ks-term-pane .xterm-rows")?.textContent ?? ""), null, { timeout: 30000 });
    res.terminal = "opened";
  }
  await page.waitForTimeout(1500);
  const [session] = await (await api("/api/sessions")).json();
  const r = await api(`/api/kernels/${session.kernel.id}/restart`, { method: "POST" });
  res.restart_http = r.status;
  await page.waitForTimeout(3000);
  if (process.env.WAIT_IDLE === "1") {
    const ti = Date.now();
    res.idle_without_rerun = await idle(90000).then(() => `Idle after ${Date.now() - ti + 3000} ms`, async () => `still ${((await status()).match(/\|\s*(\w+)/) ?? [])[1]} after 93 s`);
  }
  if (process.env.RELOAD === "1") {
    await page.reload();
    await idle(90000);
    res.reloaded = true;
  }
  const t = Date.now();
  const second = await runCell(first);
  res.rerun_after_rest_restart = `${second} in ${Date.now() - t} ms`;
  await page.waitForTimeout(5000);
  res.status_5s_after_rerun = ((await status()).match(/\|\s*(\w+)/) ?? [])[1];
  if (MODE.startsWith("studio")) {
    const { execFileSync } = await import("node:child_process");
    const runtimes = () => { try { return execFileSync("pgrep", ["-f", "kernelstudio-runtime"]).toString().trim().split("\n").filter(Boolean).length; } catch { return 0; } };
    const ide = page.locator(".ks-root").first();
    res.prior_terminals_after_relaunch = await ide.locator(".ks-term-item").count();
    await ide.getByRole("button", { name: /Start a terminal/ }).click({ timeout: 30000 });
    await page.waitForFunction(() => /demo:/.test(document.querySelector(".ks-term-pane .xterm-rows")?.textContent ?? ""), null, { timeout: 30000 });
    await ide.locator(".xterm-helper-textarea").first().focus();
    await page.keyboard.type("echo after-restart-$((6*7))\n", { delay: 5 });
    await page.waitForFunction(() => /after-restart-42/.test(document.querySelector(".ks-term-pane .xterm-rows")?.textContent ?? ""), null, { timeout: 30000 });
    res.new_terminal_works_after_relaunch = true;
    res.runtimes = runtimes();
  }
} catch (e) {
  res.failure = String(e).split("\n")[0];
  res.statusbar = (await status().catch(() => "")).slice(0, 80);
}
res.page_errors = errors;
console.log(JSON.stringify(res));
await browser.close();
process.exit(res.failure ? 1 : 0);
