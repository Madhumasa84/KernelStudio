// Kernel restart recovery in JupyterLab.
//
// 1. Restart from Lab's Kernel menu: relaunching gives a working terminal
//    without reloading the page.
// 2. Restart through the Jupyter server's REST API, as another tab or a script
//    would. The old view must stop claiming a live connection. A relaunched
//    view must either work or say "Notebook kernel restarted" (or that the
//    kernel does not reply), never show a connected terminal that cannot
//    respond. Reloading and relaunching then gives a working terminal.
//
// Run against a fresh scripts/e2e-workspace.sh fixture on 127.0.0.1:
//
//   JUPYTER_TOKEN=... [JUPYTER_URL=http://127.0.0.1:8899] [OUT=dir] node restart.mjs
import { chromium } from "playwright-core";
import { HOST_NAME, SERVER as URL_, TOKEN, hostError, kernelIdle, openNotebook } from "./host.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const OUT = process.env.OUT;
assert.equal(new URL(URL_).hostname, "127.0.0.1");
if (OUT) mkdirSync(OUT, { recursive: true });

const api = async (path, method = "GET", data) => {
  const r = await fetch(`${URL_}/api/${path}`, { method, headers: { Authorization: `token ${TOKEN}` }, body: data ? JSON.stringify(data) : undefined });
  assert(r.ok, `${method} ${path}: ${r.status}`);
  return r.status === 204 ? null : r.json();
};
// Processes whose executable is the runtime (not every command line that names it).
const runtimes = () => {
  try {
    return execFileSync("pgrep", ["-f", "^[^ ]*kernelstudio-runtime( |$)"]).toString().trim().split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
};

for (const s of await api("sessions")) await api(`sessions/${s.id}`, "DELETE");
const results = { checks: [], observed: {}, errors: [] };
const pass = (name, detail) => {
  results.checks.push(detail === undefined ? name : { name, detail });
  console.log(name, detail === undefined ? "" : JSON.stringify(detail));
};

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
page.on("pageerror", (e) => { if (!hostError(String(e))) results.errors.push(String(e).split("\n")[0]); });
const root = () => page.locator(".ks-root").last();
const idle = () => kernelIdle(page);
const shot = (name) => (OUT ? page.screenshot({ path: `${OUT}/${name}.png` }) : null);
const conn = () => root().evaluate((el) => (el.querySelector(".ks-status")?.className.match(/conn-(\w+)/) ?? [])[1] ?? "none");
async function launch() {
  await page.locator(".jp-Notebook .jp-Cell").first().locator(".jp-InputArea .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
}
/** Opens a terminal in the newest IDE view and checks it echoes a command. */
async function terminalWorks(tag) {
  const ide = root();
  const before = await ide.locator(".ks-term-item").count();
  await ide.getByRole("button", { name: "New terminal" }).first().click();
  // Wait for the new terminal itself: a view that reattached to a running
  // session already shows an older terminal with a prompt, and keys typed
  // before the new one takes over the pane would go to that one.
  await page.waitForFunction((n) => {
    const ide = [...document.querySelectorAll(".ks-root")].at(-1);
    const items = [...(ide?.querySelectorAll(".ks-term-item") ?? [])];
    const text = ide?.querySelector(".ks-term-pane .xterm-rows")?.textContent ?? "";
    return items.length > n && items.at(-1).classList.contains("active") && /^\s*demo:\S*\$\s*$/.test(text);
  }, before, { timeout: 30000 });
  await ide.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.type(`echo ${tag}-$((6*7))\n`, { delay: 5 });
  await page.waitForFunction((t) => {
    const rows = [...document.querySelectorAll(".ks-root")].at(-1)?.querySelector(".ks-term-pane .xterm-rows");
    return (rows?.textContent ?? "").includes(`${t}-42`);
  }, tag, { timeout: 30000 });
}

try {
  await openNotebook(page);
  await idle();
  await launch();
  await root().locator(".conn-connected").waitFor({ timeout: 60000 });
  await terminalWorks("first");
  pass("Launch and terminal before any restart");

  // 1. The application's own restart, from its Kernel menu.
  await page.locator(".lm-MenuBar-itemLabel").filter({ hasText: /^Kernel$/ }).click();
  await page.locator(".lm-Menu-itemLabel").filter({ hasText: /^Restart Kernel(…|\.\.\.)?$/ }).first().click();
  const [menuRestart] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname.endsWith("/restart") && r.request().method() === "POST"),
    page.locator(".jp-Dialog .jp-mod-accept").click({ timeout: 10000 }),
  ]);
  assert(menuRestart.ok());
  await idle();
  await launch();
  await root().locator(".conn-connected").waitFor({ timeout: 60000 });
  assert.equal(await root().locator(".ks-term-item").count(), 0, "no terminals survive a restart");
  await terminalWorks("menu");
  assert.equal(runtimes(), 1);
  pass(`${HOST_NAME} menu restart: relaunch works without a reload, one runtime`);

  // 2. Restart behind the page's back.
  const [session] = await api("sessions");
  await api(`kernels/${session.kernel.id}/restart`, "POST");
  await page.waitForFunction(() => {
    const el = [...document.querySelectorAll(".ks-root")].at(-1)?.querySelector(".ks-status");
    return el && !el.classList.contains("conn-connected");
  }, null, { timeout: 45000 });
  results.observed.old_view_after_rest_restart = await conn();
  await shot("old-view-after-rest-restart");
  pass("REST restart: the old view stops claiming a connection", results.observed.old_view_after_rest_restart);

  // Relaunch without reloading: the case JupyterLab cannot recover from.
  await launch();
  const t0 = Date.now();
  await page.waitForFunction(() => {
    const roots = [...document.querySelectorAll(".ks-root")];
    const el = roots.at(-1)?.querySelector(".ks-status");
    return roots.length && el && /conn-(connected|stale|unresponsive)/.test(el.className);
  }, null, { timeout: 60000 });
  let state = await conn();
  if (state === "connected") {
    // Some kernels route the hello but refuse what follows: give the
    // terminal a chance, and accept only a working one or a clear report.
    const works = await terminalWorks("relaunch").then(() => true, () => false);
    state = works ? "connected-working" : await conn();
  }
  results.observed.relaunch_without_reload = { state, ms: Date.now() - t0 };
  await shot("relaunch-without-reload");
  assert(["connected-working", "stale", "unresponsive"].includes(state), `relaunched view state ${state}`);
  if (state === "stale") {
    const text = await root().locator(".ks-overlay").textContent();
    assert(text.includes("Notebook kernel restarted. Reload the page and relaunch KernelStudio."), text);
    assert(await root().getByRole("button", { name: "Reload page" }).isVisible());
  }
  if (state === "unresponsive") {
    assert((await root().locator(".ks-warn-bar").textContent()).includes("reload the page and relaunch KernelStudio"));
  }
  pass("REST restart then relaunch: works, or reports the restart instead of a dead terminal", results.observed.relaunch_without_reload);

  // Recover: the IDE's own Reload button when shown, else a page reload.
  const reload = root().getByRole("button", { name: "Reload page" });
  if (await reload.isVisible().catch(() => false)) {
    await Promise.all([page.waitForEvent("load"), reload.click()]);
    results.observed.recovered_with = "Reload page button";
  } else {
    await page.reload();
    results.observed.recovered_with = "page reload";
  }
  await idle();
  await launch();
  await root().locator(".conn-connected").waitFor({ timeout: 60000 });
  await terminalWorks("reloaded");
  await page.waitForTimeout(1000);
  results.observed.runtimes_after_recovery = runtimes();
  assert.equal(results.observed.runtimes_after_recovery, 1);
  await shot("recovered");
  pass("Reload and relaunch: new terminal works, one runtime", results.observed.recovered_with);
  assert.deepEqual(results.errors, []);
} catch (e) {
  results.failure = String(e).split("\n")[0];
  await shot("failure").catch(() => {});
} finally {
  await browser.close();
  if (OUT) writeFileSync(`${OUT}/restart.json`, JSON.stringify(results, null, 1));
}
console.log(JSON.stringify(results.observed));
if (results.failure) {
  console.error("FAILED:", results.failure);
  process.exit(1);
}
