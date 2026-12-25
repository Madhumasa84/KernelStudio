// Opening a repository in one step, in a real JupyterLab: launch(repo=...)
// and "Open a GitHub repository" on the welcome page. The repository is
// served by a local `git daemon`, so the test needs no network.
//
//   JUPYTER_URL=http://127.0.0.1:8899 JUPYTER_TOKEN=... CHROMIUM=/path/to/chromium \
//   OUT=out node repository.mjs
//
// The Jupyter server must run in a workspace made by scripts/e2e-workspace.sh.

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { chromium } from "playwright-core";
import { SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook } from "./host.mjs";

const OUT = path.resolve(process.env.OUT ?? "out");
mkdirSync(OUT, { recursive: true });

const results = { started: new Date().toISOString(), checks: [] };
const check = (name, ok, detail = "") => {
  results.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const api = (p, init) => fetch(`${URL}${p}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
const inWorkspace = async (p) => (await api(`/api/contents/${p}?content=0`)).status === 200;

// ---------------------------------------------------------------- remote
// A small repository with a README and a requirements file that installs
// nothing (so the install step needs no network either).
const REMOTE = path.join(OUT, "remote");
rmSync(REMOTE, { recursive: true, force: true });
mkdirSync(path.join(REMOTE, "src"), { recursive: true });
writeFileSync(path.join(REMOTE, "src", "README.md"), "# Paper code\n\nCode for the paper.\n");
writeFileSync(path.join(REMOTE, "src", "requirements.txt"), "# no packages needed\n");
writeFileSync(path.join(REMOTE, "src", "train.py"), 'print("training")\n');
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Demo", "-c", "user.email=demo@example.com", "-c", "init.defaultBranch=main", ...args], { cwd, stdio: "pipe" });
git(path.join(REMOTE, "src"), "init", "-q");
git(path.join(REMOTE, "src"), "add", "-A");
git(path.join(REMOTE, "src"), "commit", "-q", "-m", "Initial commit");
git(REMOTE, "clone", "-q", "--bare", "src", "paper-code.git");

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().on("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});
const PORT = await freePort();
const daemon = spawn("git", ["daemon", "--reuseaddr", "--export-all", `--base-path=${REMOTE}`, "--listen=127.0.0.1", `--port=${PORT}`, REMOTE], { stdio: "ignore" });
const REPO = `git://127.0.0.1:${PORT}/paper-code.git`;
for (let i = 0; ; i++) {
  const up = await new Promise((r) => {
    const c = net.connect(PORT, "127.0.0.1").on("connect", () => { c.destroy(); r(true); }).on("error", () => r(false));
  });
  if (up) break;
  if (i > 50) throw new Error("git daemon did not start");
  await new Promise((r) => setTimeout(r, 100));
}

// ---------------------------------------------------------------- notebook
for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
{
  const nb = await (await api("/api/contents/demo.ipynb?content=1")).json();
  for (const c of nb.content.cells) if (c.cell_type === "code") Object.assign(c, { outputs: [], execution_count: null });
  nb.content.cells[0].source = `import kernelstudio\nstudio = kernelstudio.launch(height=760, repo="${REPO}")`;
  await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb.content }) });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, colorScheme: "dark", deviceScaleFactor: 1 });
const page = await ctx.newPage();
const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => { if (!hostError(String(e))) consoleErrors.push(String(e)); });

// The newest rendering of the IDE (running the cell again makes another).
const ide = page.locator(".ks-root").last();
const dialog = ide.locator(".ks-dialog");
const dialogTitle = async (timeout = 30000) => {
  await dialog.waitFor({ timeout });
  return dialog.locator("h2").textContent();
};
const noDialogFor = async (ms) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await page.waitForTimeout(100)) if (await dialog.count()) return false;
  return true;
};
const treeNames = () => ide.locator(".ks-tree .ks-tree-name").allTextContents();
const termText = () => page.evaluate(() => [...document.querySelectorAll(".ks-term-pane .xterm-rows")].at(-1)?.textContent ?? "");
async function runLaunchCell() {
  await kernelIdle(page);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
  await ide.waitFor({ timeout: 60000 });
  await ide.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
}

try {
  await openNotebook(page);
  await page.waitForTimeout(1000);
  await page.keyboard.press("Control+b").catch(() => {});

  // ------------------------------------------------------------ launch(repo=...)
  await runLaunchCell();
  check("launch(repo=...) asks before it clones", (await dialogTitle()) === "Clone repository?", (await dialog.locator("p").textContent()) ?? "");
  await page.screenshot({ path: `${OUT}/01-clone-question.png` });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await page.waitForTimeout(1500);
  check("Declining clones nothing", !(await inWorkspace("paper-code")) && (await ide.locator(".ks-term-item").count()) === 0);

  // ------------------------------------------------------------ welcome page
  await ide.getByRole("button", { name: "Open a GitHub repository" }).click();
  check("The welcome page asks which repository to open", (await dialogTitle()) === "Open a GitHub repository");
  await dialog.locator("input").fill(REPO);
  await dialog.getByRole("button", { name: "OK" }).click();
  check("It asks again before cloning", (await dialogTitle()) === "Clone repository?");
  await dialog.getByRole("button", { name: "Clone" }).click();

  check("After the clone it offers to install the requirements", (await dialogTitle(60000)) === "Install the repository's requirements?", (await dialog.locator("p").textContent()) ?? "");
  check("The clone ran in a visible terminal", /Cloning into 'paper-code'/.test(await termText()) && (await ide.locator(".ks-term-item").first().textContent())?.includes("git clone paper-code"));
  check("The repository is in the workspace", await inWorkspace("paper-code/train.py"));
  check("Its README is open", (await ide.locator(".ks-tab.active .ks-tab-title").textContent()) === "README.md" && /Code for the paper/.test((await ide.locator(".ks-editor-area, .ks-main").first().textContent()) ?? ""));
  const names = await treeNames();
  check("Its folder is open in the explorer", ["paper-code", "README.md", "requirements.txt", "train.py"].every((n) => names.includes(n)), names.join(", "));
  check("Its folder is selected", ((await ide.locator(".ks-tree-row.selected .ks-tree-name").textContent()) ?? "") === "paper-code");
  await page.screenshot({ path: `${OUT}/02-install-question.png` });

  await dialog.getByRole("button", { name: "Install" }).click();
  await ide.locator(".ks-term-item", { hasText: "pip install: paper-code" }).waitFor({ timeout: 30000 });
  await page.waitForFunction(() => /\[process exited with code \d+\]/.test([...document.querySelectorAll(".ks-term-pane .xterm-rows")].at(-1)?.textContent ?? ""), null, { timeout: 120000 });
  check("pip install -r requirements.txt ran with the notebook's Python and succeeded", /\[process exited with code 0\]/.test(await termText()), (await termText()).trim().slice(-160));
  await ide.screenshot({ path: `${OUT}/03-opened.png` });

  // ------------------------------------------------------------ already there
  await ide.getByRole("tab", { name: /Welcome/ }).first().click().catch(() => {});
  await ide.getByRole("button", { name: "Open a GitHub repository" }).click();
  await dialogTitle();
  await dialog.locator("input").fill(REPO);
  await dialog.getByRole("button", { name: "OK" }).click();
  await ide.locator(".ks-toast", { hasText: "paper-code already exists in the workspace." }).waitFor({ timeout: 15000 });
  check("A repository that is already there is shown, not cloned again", (await noDialogFor(1500)) && (await ide.locator(".ks-term-item").count()) === 2);

  // Running the cell again renders the IDE again: no question, no notice.
  await runLaunchCell();
  const quiet = await noDialogFor(4000);
  check("launch(repo=...) for a repository that is there asks nothing", quiet && (await ide.locator(".ks-toast", { hasText: "already exists" }).count()) === 0);
  await ide.locator(".ks-tree-row.selected .ks-tree-name", { hasText: "paper-code" }).waitFor({ timeout: 15000 });
  check("and shows its folder", (await treeNames()).includes("train.py"));

  const errors = consoleErrors.filter((e) => !/favicon|Failed to load resource/.test(e));
  check("No errors in the browser console", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  check("Run completed", false, String(e?.stack ?? e));
  await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => {});
} finally {
  await browser.close();
  daemon.kill();
  results.finished = new Date().toISOString();
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  const failed = results.checks.filter((c) => !c.ok);
  console.log(`\n${results.checks.length - failed.length}/${results.checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
