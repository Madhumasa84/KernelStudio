// End-to-end test of KernelStudio inside a real JupyterLab, driven through
// the browser exactly as a user would. Produces screenshots and timings.
//
//   JUPYTER_URL=http://127.0.0.1:8899 JUPYTER_TOKEN=... CHROMIUM=/path/to/chromium \
//   OUT=../docs/screenshots/jupyterlab node jupyter.mjs
//
// The Jupyter server must run in a directory containing demo.ipynb and the
// project/ folder created by scripts/e2e-workspace.sh.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { HOST_NAME, SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook } from "./host.mjs";

const OUT = process.env.OUT ?? "out";
const THEME = process.env.THEME ?? "dark";
mkdirSync(OUT, { recursive: true });

const results = { started: new Date().toISOString(), checks: [], timings: {} };
const check = (name, ok, detail = "") => {
  results.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// Start from a fresh kernel: shut down any session left by an earlier run.
const api = (path, init) => fetch(`${URL}${path}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
async function shutdownKernels() {
  for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
}
// Processes whose executable is the runtime (not every command line that names it).
const runtimePids = () => {
  try { return execFileSync("pgrep", ["-f", "^[^ ]*kernelstudio-runtime( |$)"]).toString().trim().split("\n").filter(Boolean); } catch { return []; }
};
await shutdownKernels();
// Saved widget outputs from an earlier run point at models of a kernel that
// is gone; JupyterLab logs "widget model not found" for them. Start clean.
{
  const nb = await (await api("/api/contents/demo.ipynb?content=1")).json();
  for (const c of nb.content.cells) if (c.cell_type === "code") Object.assign(c, { outputs: [], execution_count: null });
  await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb.content }) });
}

const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium",
  headless: true,
  args: ["--no-sandbox", "--disable-gpu"],
});
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, colorScheme: THEME, deviceScaleFactor: 1 });
const page = await ctx.newPage();
const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => { if (!hostError(String(e))) consoleErrors.push(String(e)); });

const root = page.locator(".ks-root");
const shot = async (name, target = root) => {
  await page.waitForTimeout(300);
  await target.screenshot({ path: `${OUT}/${name}.png` });
};
const termText = () => page.evaluate(() => [...document.querySelectorAll(".ks-term-pane .xterm-rows")].map((e) => e.textContent).join("\n"));
async function waitTerm(re, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (re.test(await termText())) return Date.now() - t0;
    await page.waitForTimeout(50);
  }
  throw new Error(`terminal never showed ${re}; last:\n${(await termText()).slice(-500)}`);
}
async function typeTerm(text) {
  await page.locator(".ks-term-pane .xterm-helper-textarea").first().focus();
  await page.keyboard.type(text, { delay: 2 });
}
// Open an activity view (clicking the active one collapses it, as in VS Code).
// Run the launch cell only once the kernel is reported idle: a cell run
// while the kernel connection is still being set up can stay queued.
async function runLaunchCell(p) {
  await kernelIdle(p);
  await p.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  const t = Date.now();
  await p.keyboard.press("Shift+Enter");
  return t;
}
async function activity(label) {
  const b = root.locator(`.ks-activity button[aria-label="${label}"]`);
  if (!(await b.getAttribute("class"))?.includes("active")) await b.click();
}

try {
  // ------------------------------------------------------------ launch
  await openNotebook(page);
  await page.waitForTimeout(1000);
  // Collapse JupyterLab's left sidebar for room.
  await page.keyboard.press("Control+b").catch(() => {});
  const t0 = await runLaunchCell(page);
  await root.waitFor({ timeout: 60000 });
  await page.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
  results.timings.launch_to_connected_ms = Date.now() - t0;
  check(`IDE renders and connects in ${HOST_NAME}`, true, `${results.timings.launch_to_connected_ms} ms from Shift+Enter`);

  // ------------------------------------------------------------ fits the window
  // The IDE's height, and the part of the notebook that shows at a time.
  const sizes = () => page.evaluate(() => {
    const ide = document.querySelector(".ks-root");
    let box = ide.parentElement;
    while (box && !(box.scrollHeight > box.clientHeight && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
    ide.scrollIntoView({ block: "center" });
    const r = ide.getBoundingClientRect(), b = box?.getBoundingClientRect();
    return { ide: Math.round(r.height), shown: box?.clientHeight ?? null, inside: !!b && r.top >= b.top && r.bottom <= b.bottom };
  });
  const asked = (await sizes()).ide;
  await page.setViewportSize({ width: 1500, height: 620 });
  await page.waitForFunction((h) => document.querySelector(".ks-root").getBoundingClientRect().height < h, asked, { timeout: 10000 }).catch(() => {});
  await page.waitForTimeout(300);
  const small = await sizes();
  check("In a short window the IDE is as tall as what the notebook shows, with its tabs and status bar on screen together",
    asked === 760 && small.inside && small.ide >= 360 && small.ide < asked, JSON.stringify({ asked, ...small }));
  await page.setViewportSize({ width: 1500, height: 1000 });
  await page.waitForFunction((h) => Math.round(document.querySelector(".ks-root").getBoundingClientRect().height) === h, asked, { timeout: 10000 }).catch(() => {});
  check("and it has the height that was asked for again when the window is tall enough", (await sizes()).ide === asked, `${(await sizes()).ide} px`);

  await page.evaluate(() => document.querySelector(".ks-root")?.scrollIntoView());
  await shot("01-welcome");

  // ------------------------------------------------------------ terminal
  await root.getByRole("button", { name: "New terminal" }).first().click();
  await page.locator(".ks-term-pane .xterm-rows").first().waitFor();
  await waitTerm(/\$ ?$/m, 15000).catch(() => {});
  await page.waitForTimeout(500);
  await typeTerm("echo ks-$((6*7)) && cd project && python -c 'import sys; print(sys.version.split()[0])'\n");
  await waitTerm(/ks-42/);
  check("Interactive terminal runs shell commands", true);

  // Keystroke echo latency: type a marker character and time its echo.
  const lat = [];
  for (let i = 0; i < 10; i++) {
    const marker = String.fromCharCode(97 + i);
    const before = (await termText()).split(marker).length;
    const s = Date.now();
    await page.keyboard.type(marker);
    while ((await termText()).split(marker).length <= before && Date.now() - s < 3000) await page.waitForTimeout(5);
    lat.push(Date.now() - s);
  }
  await page.keyboard.press("Control+u");
  lat.sort((a, b) => a - b);
  results.timings.keystroke_echo_ms = { median: lat[5], p90: lat[8], max: lat[9], note: "includes ~5 ms polling granularity of the test" };
  check("Keystroke echo latency measured", lat[5] < 250, `median ${lat[5]} ms, p90 ${lat[8]} ms`);

  // Notebook shortcuts must not fire while typing in the IDE (e.g. "dd" deletes a cell in command mode).
  const cellsBefore = await page.locator(".jp-Notebook .jp-Cell").count();
  await typeTerm("# dd aa bb\n");
  await page.waitForTimeout(300);
  check("Typing in the terminal does not trigger notebook shortcuts", (await page.locator(".jp-Notebook .jp-Cell").count()) === cellsBefore);

  await shot("02-terminal");

  // Output flood: the UI must stay responsive while a terminal floods.
  // The marker is computed by the shell so the echoed command line cannot match it.
  await typeTerm("head -c 30000000 /dev/zero | tr '\\0' 'x' | fold -w 200; echo FLOOD-$((40+2))-DONE\n");
  const fs0 = Date.now();
  let worstFrame = 0;
  const frames = page.evaluate(() => new Promise((res) => {
    let last = performance.now(), worst = 0; const end = last + 4000;
    const tick = (t) => { worst = Math.max(worst, t - last); last = t; if (t < end) requestAnimationFrame(tick); else res(worst); };
    requestAnimationFrame(tick);
  }));
  await waitTerm(/FLOOD-42-DONE/, 120000);
  results.timings.flood_30MB_ms = Date.now() - fs0;
  worstFrame = await frames;
  results.timings.flood_worst_frame_gap_ms = Math.round(worstFrame);
  check("30 MB output flood completes with bounded UI stalls", worstFrame < 1000, `${results.timings.flood_30MB_ms} ms total, worst frame gap ${Math.round(worstFrame)} ms`);
  await typeTerm("clear\n");

  // ------------------------------------------------------------ explorer + editor
  await activity("Explorer");
  const tree = root.locator(".ks-tree");
  await tree.getByText("project", { exact: true }).first().click();
  await tree.getByText("train.py", { exact: true }).first().click();
  await root.locator(".ks-cm-host .cm-content").waitFor();
  await page.waitForFunction(() => document.querySelector(".ks-cm-host .cm-content")?.textContent?.includes("Experiment"));
  check("File explorer opens files in the editor", true);

  // Run the experiment with the editor's Run button (uses the kernel's interpreter).
  await root.getByRole("button", { name: "Run", exact: true }).click();
  await waitTerm(/done: w=/, 60000);
  check("Run current file: CPU experiment runs and logs metrics", true);
  await shot("02b-run-file");
  await root.locator(".ks-cm-host .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\n# edited in KernelStudio\n");
  await page.keyboard.press("Control+s");
  await root.locator(".ks-toast.success").first().waitFor({ timeout: 10000 });
  check("Editor saves with Ctrl+S", true);
  await shot("03-editor");

  // Back to the interactive shell (the run terminal is a separate session).
  await root.locator(".ks-term-item").first().click();
  // Conflict: make the buffer dirty, then change the file from "an agent" in the terminal.
  await root.locator(".ks-cm-host .cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("# unsaved local edit\n");
  await typeTerm("echo '# appended by an agent' >> train.py\n");
  await root.locator(".ks-conflict").waitFor({ timeout: 15000 });
  check("External change to a dirty buffer shows a conflict instead of overwriting", true);
  await shot("04-conflict");
  await root.getByRole("button", { name: "Compare" }).click();
  await root.locator(".ks-diff .cm-mergeView").waitFor({ timeout: 10000 });
  check("Side-by-side diff of disk vs buffer", true);
  await shot("05-diff");
  // Close the diff tab, reload the file from disk.
  await root.locator(".ks-tab.active .ks-tab-close").click();
  await root.locator(".ks-tab", { hasText: "train.py" }).click();
  await root.getByRole("button", { name: "Reload from disk" }).click();
  await page.waitForFunction(() => document.querySelector(".ks-cm-host .cm-content")?.textContent?.includes("appended by an agent"));
  check("Reload from disk keeps the agent's change", true);

  // CSV preview with schema/statistics.
  await tree.getByText("data", { exact: true }).first().click();
  await tree.getByText("iris_sample.csv", { exact: true }).first().click();
  await root.locator(".ks-table-view .ks-table").first().waitFor({ timeout: 20000 });
  check("CSV preview with schema and statistics", (await root.locator(".ks-table-view").innerText()).includes("species"));
  await shot("06-dataset-preview");

  // ------------------------------------------------------------ git
  await activity("Source control");
  const git = root.locator(".ks-git");
  await git.locator('input[aria-label="Repository folder"]').fill("project");
  await git.locator('input[aria-label="Repository folder"]').press("Tab");
  await git.getByText(/Changes \(\d+\)/).waitFor({ timeout: 20000 });
  await git.getByRole("button", { name: "Stage all" }).click();
  await git.getByText(/Staged \(1\)/).waitFor({ timeout: 10000 });
  await git.locator('textarea[aria-label="Commit message"]').fill("Edit train.py from KernelStudio");
  await git.getByRole("button", { name: /^Commit/ }).click();
  await root.locator(".ks-toast.success", { hasText: "Committed" }).waitFor({ timeout: 15000 });
  check("Git stage and commit", true);
  await git.getByText("History").click();
  await shot("07-git");

  // ------------------------------------------------------------ experiments
  await activity("Experiments");
  const exp = root.locator(".ks-experiments");
  await exp.getByLabel("Experiment").selectOption("demo-logreg");
  const boxes = exp.locator('input[type="checkbox"][aria-label^="Select "]');
  await boxes.first().waitFor({ timeout: 15000 });
  for (let i = 0; i < Math.min(2, await boxes.count()); i++) await boxes.nth(i).check();
  await exp.getByRole("button", { name: /Show curves|Compare/ }).click();
  await root.locator(".ks-chart canvas").first().waitFor({ timeout: 10000 });
  check("Experiment tracking: run listed and curves plotted", true);
  await shot("08-experiments");

  // ------------------------------------------------------------ resources
  await activity("Resources");
  await root.locator(".ks-resources .ks-tile").first().waitFor();
  await page.waitForTimeout(4500);
  check("Resource dashboard shows CPU, memory, disk", (await root.locator(".ks-resources").innerText()).includes("Memory"));
  await shot("09-resources");

  // ------------------------------------------------------------ agents
  await activity("Coding agents");
  await root.locator(".ks-agents .ks-agent-card").first().waitFor({ timeout: 60000 });
  const agentsText = await root.locator(".ks-agents").innerText();
  check("Agent manager detects agents", /Claude Code/.test(agentsText) && /Codex/.test(agentsText));
  await shot("10-agents");

  // Launch each agent's own interactive CLI in a KernelStudio terminal, check
  // that its TUI renders and takes keyboard input, then stop it from the
  // session list. Opt-in: the Jupyter server must run with CLAUDE_CONFIG_DIR
  // and CODEX_HOME pointing at empty folders, so the agents start at their
  // first-run screens and never see the tester's own sign-in or settings.
  // No prompt is ever sent to an agent.
  if (process.env.E2E_LAUNCH_AGENTS === "1") {
    const agents = [
      { name: "Claude Code", screen: /Let'?s\s*get\s*started|text\s*style\s*that\s*looks|Auto\s*\(match\s*terminal\)/i, shot: "10b-claude-code" },
      { name: "Codex CLI", screen: /Codex[\s\S]*(sign\s*in|API\s*key|ChatGPT|Welcome)|(sign\s*in|API\s*key|ChatGPT|Welcome)[\s\S]*Codex/i, shot: "10c-codex" },
    ];
    for (const a of agents) {
      await root.locator(".ks-agent-card").filter({ hasText: a.name }).getByRole("button", { name: "Launch" }).click();
      const ms = await waitTerm(a.screen, 45000).catch(() => -1);
      const rendered = ms >= 0;
      await shot(a.shot);
      const sessions = root.locator(".ks-agents .ks-list-row");
      const listed = (await sessions.count()) === 1;
      await sessions.first().getByRole("button", { name: "Stop" }).click();
      await root.getByRole("button", { name: "Stop and close" }).click().catch(() => {});
      await root.getByText("No agent is running.").waitFor({ timeout: 15000 }).catch(() => {});
      const stopped = await root.getByText("No agent is running.").isVisible();
      check(`${a.name} runs interactively in a KernelStudio terminal and stops cleanly`, rendered && listed && stopped,
        rendered ? `first-run screen after ${ms} ms; listed=${listed}, stopped=${stopped}` : `screen not seen: ${(await termText()).slice(-300).replace(/\s+/g, " ")}`);
    }
  }

  // ------------------------------------------------------------ workspace export
  await activity("Save & restore");
  const ws = root.locator(".ks-workspace");
  await ws.locator('input[aria-label="Folder"]').fill("project");
  await ws.getByRole("button", { name: "Review files" }).click();
  await ws.getByText(/Included \(\d+\)/).waitFor({ timeout: 30000 });
  await ws.getByText(/Credentials \(never exported\)/).click();
  const wsText = await ws.innerText();
  check("Export review lists .env as never exported", /\.env/.test(wsText));
  await shot("11-export-review");

  // ------------------------------------------------------------ palette + light theme
  await page.keyboard.press("Escape");
  await root.locator(".ks-cm-host .cm-content").click().catch(() => {});
  await page.keyboard.press("Control+Shift+P");
  await root.locator(".ks-palette").waitFor({ timeout: 5000 });
  await page.keyboard.type("term");
  check("Command palette opens with Ctrl+Shift+P", true);
  await shot("12-command-palette");
  await page.keyboard.press("Escape");

  await activity("Processes");
  await root.locator(".ks-processes .ks-proc").first().waitFor({ timeout: 10000 });
  check("Process manager lists managed processes", true);
  await shot("13-processes");

  // ------------------------------------------------------------ every view
  // Open each side view in turn: none may throw, unmount the IDE, or render
  // a raw object ("[object Object]").
  {
    const views = ["Explorer", "Search", "Source control", "Models", "Datasets", "Experiments", "Processes",
      "Resources", "Save & restore", "Templates", "Settings"];
    const before = consoleErrors.length;
    const bad = [];
    for (const v of views) {
      await activity(v);
      await page.waitForTimeout(700);
      if (!(await root.locator(".ks-activity").isVisible().catch(() => false))) { bad.push(`${v}: IDE no longer rendered`); break; }
      if ((await root.innerText()).includes("[object Object]")) bad.push(`${v}: shows [object Object]`);
      if (v === "Templates") await shot("16-templates");
      if (v === "Settings") await shot("17-settings");
    }
    const errs = consoleErrors.slice(before).filter((e) => !/favicon|DevTools|kernelspecs|Failed to load resource/i.test(e));
    check("Every view opens without errors or raw objects", bad.length === 0 && errs.length === 0,
      [...bad, ...errs.map((e) => e.slice(0, 160))].join("; ") || `${views.length} views`);
  }

  // ------------------------------------------------------------ feasibility
  // What platform validation runs (notebooks/feasibility_*.ipynb), from the
  // notebook's second cell while the IDE is connected: every check must pass,
  // including the one that needs a live frontend.
  const spare = page.locator(".jp-Notebook .jp-Cell").nth(1);
  await spare.locator(".cm-content").click();
  await page.keyboard.type('from kernelstudio import feasibility\nr = feasibility.run(studio)\nprint("FEAS", r["summary"]["passed"], r["summary"]["failed"], r["checks"]["frontend_transport"]["status"])');
  await page.keyboard.press("Shift+Enter");
  const feas = spare.locator(".jp-OutputArea-output", { hasText: "FEAS" });
  await feas.waitFor({ timeout: 120000 });
  const [, passed, failed, front] = (await feas.innerText()).match(/FEAS (\d+) (\d+) (\w+)/) ?? [];
  check("Feasibility checks pass from a notebook cell, including the live frontend transport", failed === "0" && front === "passed",
    `${passed} passed, ${failed} failed, frontend ${front}`);
  await page.evaluate(() => document.querySelector(".ks-root")?.scrollIntoView());

  // ------------------------------------------------------------ reconnection
  // A second tab re-runs the cell: launch() reuses the running runtime and the
  // new output takes the session; terminals come back with their scrollback.
  // Tab 1 is put in a real background tab's state first (headless Chromium
  // reports every page as visible and focused).
  await root.locator(".ks-term-item").first().click();
  await typeTerm("echo reattach-$((5*5))\n");
  await waitTerm(/reattach-25/);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden", configurable: true });
    document.hasFocus = () => false;
  });
  const page2 = await ctx.newPage();
  await openNotebook(page2);
  await runLaunchCell(page2);
  await page2.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
  await page2.locator(".ks-term-item").first().waitFor({ timeout: 15000 });
  const termsAfter = await page2.locator(".ks-term-item").count();
  await page2.locator(".ks-term-item").first().click();
  const shown = () => page2.waitForFunction(() => /reattach-25/.test([...document.querySelectorAll(".ks-term-pane .xterm-rows")].map((e) => e.textContent).join("")), null, { timeout: 15000 }).then(() => true, () => false);
  const tScroll = Date.now();
  const first = await shown();
  const scrollMs = Date.now() - tScroll;
  // Each view that takes the session resets its terminals and replays their
  // scrollback. If JupyterLab autosaved the notebook, tab 2 first renders the
  // saved output (one view), then the re-run cell (a second), so the pane can
  // be redrawn once more: check that the scrollback is there after that too.
  await page2.waitForTimeout(1500);
  const settled = await shown();
  check("Reconnecting from a new tab restores terminals and scrollback", termsAfter >= 2 && first && settled, `${termsAfter} terminals, scrollback after ${scrollMs} ms`);
  await page.waitForTimeout(1500);
  const tab1Inactive = await page.locator(".ks-inactive").isVisible();
  const tab2Live = await page2.locator(".ks-status.conn-connected").isVisible();
  check("Only the tab that ran the cell is live; the background tab yields", tab1Inactive && tab2Live, `tab1 inactive=${tab1Inactive}, tab2 live=${tab2Live}`);
  await page2.screenshot({ path: `${OUT}/14-reconnected.png` });
  await root.locator(".ks-inactive").screenshot({ path: `${OUT}/15-inactive-overlay.png` }).catch(() => {});
  // "Use it here" takes the session back.
  await page.getByRole("button", { name: "Use it here" }).click();
  await page.locator(".ks-status.conn-connected").waitFor({ timeout: 10000 });
  await page2.locator(".ks-inactive").waitFor({ timeout: 10000 });
  check("'Use it here' moves the session to that view", true);
  await page2.close();

  // ------------------------------------------------------------ cleanup
  const before = runtimePids().length;
  await shutdownKernels();
  let left = runtimePids();
  for (let i = 0; i < 50 && left.length; i++) { await page.waitForTimeout(100); left = runtimePids(); }
  check("Kernel shutdown stops the runtime and its terminals", before > 0 && left.length === 0, `${before} runtime(s) before, ${left.length} after`);

  results.console_errors = consoleErrors.filter((e) => !/favicon|DevTools|kernelspecs|Failed to load resource/i.test(e)).slice(0, 20);
  check("No browser console errors from KernelStudio", results.console_errors.length === 0, results.console_errors.join(" | ").slice(0, 300));
} catch (e) {
  check("e2e run completed", false, String(e?.stack ?? e).slice(0, 2000));
  await page.screenshot({ path: `${OUT}/failure.png`, fullPage: false }).catch(() => {});
} finally {
  results.finished = new Date().toISOString();
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  await browser.close();
}
process.exit(results.checks.every((c) => c.ok) ? 0 : 1);
