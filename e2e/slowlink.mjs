// Typing in the IDE over a slow link, on the transport that Kaggle needs.
//
// Kaggle's notebook has no anywidget support and its kernel has no subshell,
// so there the IDE talks through three stock ipywidgets, one frame at a time
// (python/kernelstudio/_kaggle_widget.py). Each frame took about half a
// second in the recorded Kaggle session. This suite reproduces that locally:
// it launches the IDE over the same transport in JupyterLab and delays every
// kernel WebSocket message by LINK_DELAY_MS in each direction.
//
//   JUPYTER_URL=http://127.0.0.1:8899 JUPYTER_TOKEN=... CHROMIUM=/path/to/chromium \
//   OUT=out LINK_DELAY_MS=240 node slowlink.mjs
//
// It measures, and with the limits below checks:
//   * the echo of single keys typed while nothing else happens,
//   * how long after Enter a quickly typed command shows its output,
//   * the command line under the terminal: typing sends nothing, Enter sends
//     the line, Up recalls it,
//   * that output printed after 14 quiet seconds appears without a key press,
//   * that a reply arrives unchanged when its text looks like TeX,
//   * that a quiet IDE sends nothing (no keep-alive traffic).
// It also checks how the IDE sits in such a page: the rules that Kaggle's
// page has for bare elements change nothing in it, and the cell's output
// has no scrollbar of its own under it.
// REPORT_ONLY=1 prints the numbers without applying the limits. This is a
// local model of the link: it is not evidence about Kaggle itself.
//
// The Jupyter server must run in a workspace made by scripts/e2e-workspace.sh.

import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook, restyledByPage, scrollsSideways } from "./host.mjs";

const OUT = process.env.OUT ?? "out";
const DELAY = Number(process.env.LINK_DELAY_MS ?? 240);
const RT = 2 * DELAY; // one round trip on the link
const REPORT_ONLY = process.env.REPORT_ONLY === "1";
// Limits, as multiples of a round trip plus a fixed allowance for the machine.
const IDLE_ECHO_MS = Number(process.env.IDLE_ECHO_MS ?? 1.5 * RT + 200);
const TYPED_COMMAND_MS = Number(process.env.TYPED_COMMAND_MS ?? 2.5 * RT + 400);
const COMMAND_LINE_MS = Number(process.env.COMMAND_LINE_MS ?? 1.5 * RT + 300);
const LATE_OUTPUT_MS = Number(process.env.LATE_OUTPUT_MS ?? 2.5 * RT + 400);
mkdirSync(OUT, { recursive: true });

const results = { started: new Date().toISOString(), link_delay_ms: DELAY, report_only: REPORT_ONLY, checks: [], timings: {} };
const check = (name, ok, detail = "") => {
  ok = !!ok || REPORT_ONLY;
  results.checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const api = (p, init) => fetch(`${URL}${p}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });

const LAUNCH = `import kernelstudio
from kernelstudio.providers import JupyterProvider

class StockWidgets(JupyterProvider):
    """This workspace, over the stock-ipywidgets transport that Kaggle needs."""
    name = "kaggle"

studio = kernelstudio.Studio(StockWidgets(), height=760)
studio.show()`;
const STATUS = `import json
print("KS-STATUS " + json.dumps(studio.frontend_status()))`;

for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
{
  const nb = await (await api("/api/contents/demo.ipynb?content=1")).json();
  for (const c of nb.content.cells) if (c.cell_type === "code") Object.assign(c, { outputs: [], execution_count: null });
  nb.content.cells[0].source = LAUNCH;
  nb.content.cells[1].source = STATUS;
  await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb.content }) });
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, colorScheme: "dark", deviceScaleFactor: 1 });
const page = await ctx.newPage();
const consoleErrors = [];
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => { if (!hostError(String(e))) consoleErrors.push(String(e)); });

// The slow link: every message on a kernel's WebSocket arrives DELAY ms late,
// in order. `sent` counts what the page sends, for the quiet-IDE check.
let sent = 0;
await page.routeWebSocket(/\/api\/kernels\/[^/]+\/channels/, (ws) => {
  const server = ws.connectToServer();
  ws.onMessage((m) => { sent++; setTimeout(() => server.send(m), DELAY); });
  server.onMessage((m) => setTimeout(() => ws.send(m), DELAY));
});

const ide = page.locator(".ks-root");
// The terminal's rows, one per line.
const termText = () => page.evaluate(() => [...document.querySelectorAll(".ks-term-pane .xterm-rows > div")].map((e) => e.textContent.replace(/\u00a0/g, " ").trimEnd()).join("\n"));
async function waitTerm(re, timeout = 30000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (re.test(await termText())) return Date.now() - t0;
    await page.waitForTimeout(20);
  }
  throw new Error(`terminal never showed ${re}; last:\n${(await termText()).slice(-400)}`);
}
const focusTerm = () => page.locator(".ks-term-pane .xterm-helper-textarea").first().focus();
const stats = (a) => {
  const s = [...a].sort((x, y) => x - y);
  return { median: s[Math.floor(s.length / 2)], max: s.at(-1), samples: a };
};

try {
  await openNotebook(page);
  await page.waitForTimeout(1000);
  await page.keyboard.press("Control+b").catch(() => {});
  await kernelIdle(page, 120000);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
  await ide.waitFor({ timeout: 90000 });
  await ide.locator(".ks-status.conn-connected").waitFor({ timeout: 90000 });
  check("The IDE connects over stock ipywidgets", true, `link delay ${DELAY} ms each way`);

  // ------------------------------------------------------------ in Kaggle's page
  await ide.locator(".ks-welcome h1").waitFor({ timeout: 30000 });
  await page.waitForTimeout(1500);
  const wide = await scrollsSideways(page);
  check("The cell's output is no wider than its box: no scrollbar under the IDE", wide.length === 0, wide.join(" | "));
  const restyled = await restyledByPage(page);
  check("Kaggle's page rules for buttons, headings and lists change nothing in the IDE", restyled.length === 0, restyled.length ? `${restyled.length} elements, first: ${restyled.slice(0, 3).join(" | ")}`.slice(0, 700) : "");

  await ide.getByRole("button", { name: "New terminal" }).first().click();
  await page.locator(".ks-term-pane .xterm-rows").first().waitFor();
  await waitTerm(/\$$/m, 60000);
  await page.waitForTimeout(3000);

  // ------------------------------------------------------------ single keys
  await focusTerm();
  const echo = [];
  for (let i = 0; i < 8; i++) {
    const key = String.fromCharCode(97 + i);
    const before = (await termText()).split(key).length;
    const t0 = Date.now();
    await page.keyboard.type(key);
    while ((await termText()).split(key).length <= before && Date.now() - t0 < 20000) await page.waitForTimeout(10);
    echo.push(Date.now() - t0);
    await page.waitForTimeout(2500);
  }
  results.timings.idle_echo_ms = stats(echo);
  check("A key typed while idle echoes", results.timings.idle_echo_ms.median <= IDLE_ECHO_MS,
    `median ${results.timings.idle_echo_ms.median} ms, max ${results.timings.idle_echo_ms.max} ms (limit ${IDLE_ECHO_MS} ms; one round trip is ${RT} ms)`);
  await page.keyboard.press("Control+u");
  await page.waitForTimeout(3000);

  // ------------------------------------------------------------ a typed command
  const command = "echo typed-$((40+2))-with-some-more-words";
  const t1 = Date.now();
  await page.keyboard.type(command, { delay: 80 });
  const typing = Date.now() - t1;
  const t2 = Date.now();
  await page.keyboard.press("Enter");
  await waitTerm(/^typed-42-with-some-more-words/m, 60000);
  results.timings.typed_command = { chars: command.length, typing_ms: typing, output_after_enter_ms: Date.now() - t2 };
  check("A quickly typed command runs soon after Enter", Date.now() - t2 <= TYPED_COMMAND_MS,
    `${command.length} characters in ${typing} ms; output ${Date.now() - t2} ms after Enter (limit ${TYPED_COMMAND_MS} ms)`);
  check("No typed character was lost", (await termText()).includes(`$ ${command}`));
  await page.waitForTimeout(3000);

  // ------------------------------------------------------------ the command line
  // Shown by default on this transport. Typing in it is local; Enter sends the line.
  const line = ide.getByLabel(/^Command line for /);
  const shown = await line.isVisible();
  check("The command line is shown under the terminal on this transport", shown || REPORT_ONLY, shown ? "" : "not in this build");
  if (shown) {
    await line.click();
    const before = sent;
    const composed = "echo composed-$((20+3))-on-the-command-line";
    await page.keyboard.type(composed, { delay: 30 });
    check("Typing on the command line shows at once and sends nothing", (await line.inputValue()) === composed && sent === before,
      `${sent - before} messages to the kernel while typing ${composed.length} characters`);
    const t = Date.now();
    await page.keyboard.press("Enter");
    await waitTerm(/^composed-23-on-the-command-line/m, 60000);
    results.timings.command_line_ms = Date.now() - t;
    check("A line sent from the command line runs", Date.now() - t <= COMMAND_LINE_MS, `output ${Date.now() - t} ms after Enter (limit ${COMMAND_LINE_MS} ms)`);
    check("The command line is cleared after sending, and Up recalls the line",
      (await line.inputValue()) === "" && (await page.keyboard.press("ArrowUp"), await line.inputValue()) === composed);
    await line.fill("");
    await page.waitForTimeout(3000);
    await focusTerm();
  }

  // ------------------------------------------------------------ output after a quiet time
  // The shell prints the time it printed at; the same clock as this script's.
  await page.keyboard.type("sleep 14; echo late-$(date +%s%3N)\n", { delay: 20 });
  await waitTerm(/sleep 14; echo late-/, 30000);
  const waitUntil = Date.now() + 14000 + 15000;
  let late = null;
  let printed = null;
  while (Date.now() < waitUntil) {
    printed = /^late-(\d{13})$/m.exec(await termText());
    if (printed) { late = Date.now() - Number(printed[1]); break; }
    await page.waitForTimeout(25);
  }
  results.timings.late_output_ms = late;
  check("Output printed after 14 quiet seconds appears without a key press", late !== null && late <= LATE_OUTPUT_MS,
    late === null ? "it had not appeared 15 s after it was due" : `${late} ms after it was printed (limit ${LATE_OUTPUT_MS} ms)`);
  if (late === null) {
    // What the old transport needed: a key press makes the page ask.
    const t = Date.now();
    await page.keyboard.type(" ");
    await waitTerm(/^late-\d{13}$/m, 30000).then(() => { results.timings.late_output_after_key_ms = Date.now() - t; }, () => {});
    await page.keyboard.press("Backspace");
  }

  // ------------------------------------------------------------ text that looks like TeX
  // Replies pass through a label, whose text the notebook typesets.
  const TEX = String.raw`tex \[x\] \(y\) \_z $w$.txt`;
  await focusTerm();
  await page.keyboard.type(`touch '${TEX}'\n`, { delay: 20 });
  check("A reply with backslashes and dollar signs arrives as it was sent",
    await ide.locator(".ks-tree").getByText(TEX, { exact: true }).waitFor({ timeout: 20000 }).then(() => true, () => false),
    (await ide.locator(".ks-tree").allTextContents()).join(" ").slice(0, 200) || (await page.locator(".ks-kaggle").textContent()).slice(-200));

  // ------------------------------------------------------------ quiet means quiet
  await page.waitForTimeout(15000);
  const before = sent;
  await page.waitForTimeout(10000);
  results.timings.messages_in_10_quiet_seconds = sent - before;
  check("A quiet IDE sends nothing to the kernel", sent - before === 0, `${sent - before} messages in 10 s`);

  // ------------------------------------------------------------ what the transport counted
  await page.locator(".jp-Notebook .jp-Cell .cm-content").nth(1).click();
  await page.keyboard.press("Control+Enter");
  const out = page.locator(".jp-Notebook .jp-Cell").nth(1).locator(".jp-OutputArea-output");
  await out.filter({ hasText: "KS-STATUS" }).first().waitFor({ timeout: 60000 });
  results.frontend_status = JSON.parse((await out.first().textContent()).split("KS-STATUS ")[1]);
  console.log("frontend_status:", JSON.stringify(results.frontend_status));
  await ide.screenshot({ path: `${OUT}/slowlink.png` });

  const errors = consoleErrors.filter((e) => !/favicon|Failed to load resource/.test(e));
  check("No errors in the browser console", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  results.checks.push({ name: "Run completed", ok: false, detail: String(e?.stack ?? e) });
  console.log(`FAIL  Run completed — ${e?.stack ?? e}`);
  await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => {});
} finally {
  await browser.close();
  results.finished = new Date().toISOString();
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  const failed = results.checks.filter((c) => !c.ok);
  console.log(`\n${results.checks.length - failed.length}/${results.checks.length} checks passed${REPORT_ONLY ? " (report only: limits not applied)" : ""}`);
  process.exit(failed.length ? 1 : 0);
}
