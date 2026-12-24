// Dry run of a generated quickstart notebook in local JupyterLab.
//
// Runs notebooks/<NB>_quickstart.ipynb cell by cell, in a real browser, the
// way the validation instructions ask a person to:
//
// * it waits for the probe to reach 100/100 before running the probe's check;
// * it waits for the IDE to show Connected before the launch check;
// * it types in the IDE terminal while the busy cell runs;
// * it edits and saves a file in the IDE's editor before Step 9b.
//
// It leaves every MANUAL value unset and the agent steps off. So the
// notebook's own verdict must say that the interactive GUI was not
// established.
//
// This only shows that the notebook's code runs: here the Jupyter provider
// is used, not Kaggle's or Colab's. It is no evidence about Kaggle or Colab.
//
// Use a fresh scripts/e2e-workspace.sh fixture. Start JupyterLab with
// KERNELSTUDIO_WHEEL set to the release wheel (Step 3 installs it by checksum).
//
//   JUPYTER_TOKEN=... [JUPYTER_URL=http://127.0.0.1:8899] [NB=kaggle|colab] [OUT=dir] node quickstart.mjs
import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const URL_ = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN;
const NB = process.env.NB ?? "kaggle";
const OUT = process.env.OUT;
assert.equal(new URL(URL_).hostname, "127.0.0.1");
if (OUT) mkdirSync(OUT, { recursive: true });

const api = async (path, method = "GET", data) => {
  const r = await fetch(`${URL_}/api/${path}`, { method, headers: { Authorization: `token ${TOKEN}` }, body: data ? JSON.stringify(data) : undefined });
  assert(r.ok, `${method} ${path}: ${r.status}`);
  return r.status === 204 ? null : r.json();
};

const nb = JSON.parse(readFileSync(new URL(`../notebooks/${NB}_quickstart.ipynb`, import.meta.url)));
await api("contents/quickstart.ipynb", "PUT", { type: "notebook", format: "json", content: nb });
for (const s of await api("sessions")) await api(`sessions/${s.id}`, "DELETE");

/** What Step 9 asks a person to do: open a file in the IDE, edit it, save it. */
async function editInIde() {
  const ide = page.locator(".ks-root").last();
  await ide.scrollIntoViewIfNeeded();
  const tree = ide.locator(".ks-tree");
  // Clicking the active activity-bar button would close the sidebar.
  if (!(await tree.isVisible())) await ide.locator('button[aria-label="Explorer"]').click();
  for (const name of ["ks_quickstart", "files", "edit_me.py"]) {
    await tree.getByText(name, { exact: true }).first().click();
  }
  const editor = ide.locator(".ks-cm-host .cm-content").first();
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n# edited in KernelStudio");
  await page.keyboard.press("Control+s");
  await page.waitForTimeout(1500);
  steps.push({ step: "9 editor", detail: "opened ks_quickstart/files/edit_me.py from the explorer, edited and saved it" });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
const errors = [];
page.on("pageerror", (e) => errors.push(String(e).split("\n")[0]));
await page.goto(`${URL_}/lab/tree/quickstart.ipynb?token=${TOKEN}`);
await page.waitForFunction(() => /\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent ?? ""), null, { timeout: 120000 });

const cells = page.locator(".jp-Notebook .jp-Cell");
const steps = [];
const t0 = Date.now();
for (let i = 0; i < nb.cells.length; i++) {
  const c = nb.cells[i];
  if (c.cell_type !== "code") continue;
  const first = c.source.join("").split("\n")[0];
  const cell = cells.nth(i);
  // Edit first: the editor keeps the keyboard focus until the cell is clicked.
  if (first.startsWith("# Step 9b")) await editInIde();
  await cell.scrollIntoViewIfNeeded();
  await cell.locator(".jp-InputArea .cm-content").first().click();
  const started = Date.now();
  await page.keyboard.press("Control+Enter");
  if (first.includes("keeps the kernel busy")) {
    // What Step 8 asks a person to do: type in the IDE terminal while the cell runs.
    await page.waitForTimeout(2000);
    const ide = page.locator(".ks-root").last();
    if (!(await ide.locator(".ks-term-pane .xterm-helper-textarea").count())) {
      await ide.getByRole("button", { name: "New terminal" }).first().click();
    }
    await ide.locator(".ks-term-pane .xterm-helper-textarea").first().waitFor({ state: "attached", timeout: 30000 });
    await ide.locator(".ks-term-pane .xterm-helper-textarea").first().focus();
    const typed = Date.now();
    await page.keyboard.type("echo busy-$((6*7))\n");
    await page.waitForFunction(() => /busy-42/.test([...document.querySelectorAll(".ks-term-pane .xterm-rows")].map((e) => e.textContent).join("")), null, { timeout: 60000 });
    steps.push({ cell: i, step: "8 busy cell", detail: `terminal echoed during the busy cell after ${Date.now() - typed} ms` });
  }
  // A finished cell shows its execution count instead of [*].
  await cell.locator(".jp-InputPrompt").filter({ hasText: /\[\d+\]/ }).waitFor({ timeout: 600000 });
  const text = await cell.locator(".jp-OutputArea").innerText().catch(() => "");
  if (first.startsWith("# Step 6 [")) {
    await cell.getByText("100/100 round trips").waitFor({ timeout: 120000 });
  }
  if (first.startsWith("# Step 7 [MANUAL]")) {
    await cell.locator(".ks-status.conn-connected").waitFor({ timeout: 120000 });
    // The IDE only: the notebook output around it prints local paths.
    if (OUT) await cell.locator(".ks-root").screenshot({ path: `${OUT}/ide-connected.png` });
  }
  for (const m of text.matchAll(/^Step (\S+) \((.+?)\): (PASSED|FAILED|SKIPPED)/gm)) {
    steps.push({ cell: i, step: m[1], name: m[2], status: m[3] });
  }
  console.log(`cell ${i} ${((Date.now() - started) / 1000).toFixed(1)} s  ${first.slice(0, 70)}`);
}
const verdictCell = cells.nth(nb.cells.findIndex((c) => c.source.join("").startsWith("# Step 16")));
const verdictText = await verdictCell.locator(".jp-OutputArea").innerText();
// Uncaught exceptions, from the saved notebook. Save from the last code
// cell: the first cell is rendered Markdown, with no editor to click.
const lastCode = nb.cells.findLastIndex((c) => c.cell_type === "code");
await cells.nth(lastCode).locator(".jp-InputArea .cm-content").first().click();
await page.keyboard.press("Escape");
await page.keyboard.press("Control+s");
await page.waitForTimeout(2000);
const saved = (await api("contents/quickstart.ipynb")).content;
saved.cells.forEach((c, i) => {
  for (const o of c.outputs ?? []) {
    if (o.output_type === "error") steps.push({ cell: i, status: "ERROR", detail: `${o.ename}: ${o.evalue}` });
  }
});
await browser.close();

const result = { notebook: `${NB}_quickstart.ipynb`, seconds: Math.round((Date.now() - t0) / 1000), steps, verdict_output: verdictText.slice(-2500), page_errors: errors };
if (OUT) writeFileSync(`${OUT}/quickstart.json`, JSON.stringify(result, null, 1));
for (const s of steps) console.log(JSON.stringify(s));
const bad = steps.filter((s) => s.status === "FAILED" || s.status === "ERROR");
// The automated steps must pass or be skipped with a reason. With nobody
// watching, the notebook must not claim that the GUI was observed working.
assert(/not established/.test(verdictText), "the verdict must not claim an observed GUI in a dry run");
assert.equal(bad.length, 0, `failed steps: ${JSON.stringify(bad, null, 1)}`);
console.log("QUICKSTART DRY RUN PASSED");
