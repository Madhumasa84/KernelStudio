// Launches KernelStudio under JupyterLab's dark theme and checks that the IDE
// follows it. Run it like jupyter.mjs, after selecting "JupyterLab Dark" in
// the server's user settings (scripts/e2e-workspace.sh DIR dark does that).
import { mkdirSync } from "node:fs";
import { chromium } from "playwright-core";
import { SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook } from "./host.mjs";

const OUT = process.env.OUT ?? "out";
mkdirSync(OUT, { recursive: true });
const api = (path, init) => fetch(`${URL}${path}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 }, colorScheme: "light" })).newPage();
const errors = [];
page.on("pageerror", (e) => { if (!hostError(String(e))) errors.push(String(e)); });
let ok = false;
try {
  await openNotebook(page);
  await kernelIdle(page);
  const jpLight = await page.evaluate(() => document.body.dataset.jpThemeLight);
  await page.keyboard.press("Control+b").catch(() => {});
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Shift+Enter");
  const root = page.locator(".ks-root");
  await page.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
  await page.evaluate(() => document.querySelector(".ks-root")?.scrollIntoView());
  const tree = root.locator(".ks-tree");
  await tree.getByText("project", { exact: true }).first().click();
  await tree.getByText("train.py", { exact: true }).first().click();
  await root.locator(".ks-cm-host .cm-content").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(800);
  const cls = await root.getAttribute("class");
  const bg = await root.evaluate((e) => getComputedStyle(e).backgroundColor);
  await root.screenshot({ path: `${OUT}/18-dark-theme.png` });
  ok = jpLight === "false" && /\bks-dark\b/.test(cls) && errors.length === 0;
  console.log(JSON.stringify({ ok, jupyterlab_theme_light: jpLight, ide_class: cls, ide_background: bg, page_errors: errors }));
} finally {
  await browser.close();
}
process.exit(ok ? 0 : 1);
