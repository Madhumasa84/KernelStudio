// A Python language server in the editor, in a real notebook: problems beside
// the linter's, completion of a name from another file, hover, go to
// definition, and what happens when the server is stopped, turned off or
// left alone.
//
//   JUPYTER_URL=http://127.0.0.1:8899 JUPYTER_TOKEN=... CHROMIUM=/path/to/chromium \
//   OUT=out node lsp.mjs
//
// The Jupyter server must run in a workspace made by scripts/e2e-workspace.sh,
// from an environment that has basedpyright and ruff installed.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook } from "./host.mjs";

const OUT = path.resolve(process.env.OUT ?? "out");
mkdirSync(OUT, { recursive: true });

const results = { started: new Date().toISOString(), checks: [], timings: {} };
const check = (name, ok, detail = "") => {
  results.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const api = (p, init) => fetch(`${URL}${p}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
const DIR = "typed";
const write = (p, text) => api(`/api/contents/${DIR}/${p}`, { method: "PUT", body: JSON.stringify({ type: "file", format: "text", content: text }) });

// Documentation is content of the project: it must not run or call out when
// it is shown. Each attempt would set a mark.
const SHAPES = `"""Shapes."""


def area(width: float, height: float) -> float:
    """Size of a rectangle.

    <img src="https://tracker.invalid/p.png" onerror="window.__ks_mark = 'onerror'">
    <script>window.__ks_mark = 'script'</script>
    """
    return width * height


class Circle:
    radius: float = 1.0
`;
// Line 4: a type error that only the language server sees. Line 5: a name
// that both tools report.
const MAIN = `import os
import shapes

total: int = shapes.area(2, 3)
print(undefined_name, os.name)
`;

for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
{
  const nb = await (await api("/api/contents/demo.ipynb?content=1")).json();
  for (const c of nb.content.cells) if (c.cell_type === "code") Object.assign(c, { outputs: [], execution_count: null });
  nb.content.cells[0].source = "import kernelstudio\nstudio = kernelstudio.launch(height=760)";
  await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb.content }) });
  await api(`/api/contents/${DIR}`, { method: "PUT", body: JSON.stringify({ type: "directory" }) });
  await write("ruff.toml", '[lint]\nselect = ["F401", "F821"]\n');
  await write("shapes.py", SHAPES);
  await write("main.py", MAIN);
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 }, colorScheme: "dark", deviceScaleFactor: 1 })).newPage();
const consoleErrors = [];
const calledOut = [];
page.on("dialog", (d) => void d.accept().catch(() => {})); // JupyterLab's "leave this page?"
page.on("request", (r) => { if (r.url().includes("tracker.invalid")) calledOut.push(r.url()); });
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => { if (!hostError(String(e))) consoleErrors.push(String(e)); });
// What travels on the page's kernel connection, except the resource samples
// and the page's "I am here" for them (e2e/idle.mjs).
const traffic = [];
const text = (frame) => (typeof frame.payload === "string" ? frame.payload : frame.payload.toString("latin1")).replace(/[^ -~]+/g, " ");
page.on("websocket", (ws) => {
  if (!/\/api\/kernels\/[^/]+\/channels/.test(ws.url())) return;
  ws.on("framesent", (f) => { if (!text(f).includes('"k":"present"')) traffic.push(`sent ${text(f).slice(0, 300)}`); });
  ws.on("framereceived", (f) => { if (text(f).includes('"lsp.')) traffic.push(`received ${text(f).slice(0, 300)}`); });
});

const ide = page.locator(".ks-root").last();
const host = ide.locator(".ks-cm-host");
const content = host.locator(".cm-content");
const tree = ide.locator(".ks-tree");
const rows = ide.locator(".ks-problems .ks-problem");
const popup = host.locator(".cm-tooltip-autocomplete");
const editorText = () => page.evaluate(() => [...document.querySelectorAll(".ks-root .ks-cm-host .cm-line")].map((l) => l.textContent).join("\n"));
const underlined = () => page.evaluate(() => [...document.querySelectorAll(".ks-root .ks-cm-host .cm-lintRange")].map((e) => e.textContent).join(" "));
const until = async (what, timeout = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < timeout; await page.waitForTimeout(50)) if (await what()) return Date.now() - t0 + 1;
  return 0;
};
const at = async () => /Ln (\d+), Col (\d+)/.exec((await ide.locator(".ks-status").textContent()) ?? "")?.slice(1).join(":");
const front = () => ide.locator(".ks-tab.active .ks-tab-title").textContent();
const toasted = (re, timeout = 10000) => until(async () => (await ide.locator(".ks-toast").allTextContents()).some((t) => re.test(t)), timeout);
/** Middle of a word in the editor, where a mouse would point at it. */
const place = (line, name) => page.evaluate(([n, w]) => {
  const el = document.querySelectorAll(".ks-root .ks-cm-host .cm-line")[n - 1];
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let node; (node = walk.nextNode());) {
    const i = node.data.indexOf(w);
    if (i < 0) continue;
    const r = document.createRange();
    r.setStart(node, i);
    r.setEnd(node, i + w.length);
    const b = r.getBoundingClientRect();
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }
  return null;
}, [line, name]);
const clickWord = async (line, name) => { const p = await place(line, name); await page.mouse.click(p.x, p.y); };
const tab = (name) => ide.locator(".ks-tab", { hasText: name }).click();
const activity = async (name, shown) => {
  if (!(await shown.isVisible())) await ide.getByRole("button", { name, exact: true }).click();
  await shown.waitFor({ timeout: 10000 });
};
async function setting(label, on) {
  const box = ide.getByLabel(label, { exact: true });
  await activity("Settings", box);
  if ((await box.isChecked()) !== on) await box.click();
  await page.waitForTimeout(900); // stored half a second after the last change
}
const SERVER_ON = "Use a Python language server (basedpyright, pylsp or jedi-language-server)";
/** The language servers that run, as the Processes panel lists them. */
async function servers() {
  await activity("Processes", ide.locator(".ks-processes"));
  await ide.locator(".ks-processes").getByRole("button", { name: "Refresh" }).click();
  await page.waitForTimeout(500);
  return ide.locator(".ks-proc", { hasText: "language server" });
}
async function launch() {
  await openNotebook(page);
  await page.waitForTimeout(1000);
  await kernelIdle(page);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
  await ide.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
}
async function open(name) {
  await activity("Explorer", tree);
  const file = tree.getByText(name, { exact: true }).first();
  if (!(await file.isVisible())) await tree.getByText(DIR, { exact: true }).first().click();
  await file.click();
  await content.waitFor();
  await until(async () => (await front()) === name);
}

try {
  await launch();
  await page.keyboard.press("Control+b").catch(() => {});
  await setting("Autosave", false);
  check("Nothing is started before a Python file is open", (await (await servers()).count()) === 0);

  // ------------------------------------------------------------ problems
  await open("main.py");
  const first = await until(async () => /shapes\.area\(2, 3\)/.test(await underlined()), 40000);
  results.timings.first_problems_ms = first;
  check("A type error is underlined when the file is opened", first, first ? `${await underlined()}, after ${first} ms` : `is basedpyright installed in the server's environment? ${await underlined()}`);
  await ide.getByRole("button", { name: /errors, .* warnings: show problems/ }).click();
  await rows.first().waitFor({ timeout: 5000 });
  await until(async () => (await rows.count()) === 2, 5000);
  const listed = await rows.allTextContents();
  check("The Problems tab names the source of each", /not assignable to.*"int".*basedpyright reportAssignmentType · Ln 4, Col 14/s.test(listed[0]) && /ruff F821 · Ln 5, Col 7/.test(listed[1] ?? ""), listed.join(" | "));
  check("A name that both tools report is one problem", listed.length === 2 && (await ide.getByRole("tab", { name: /Problems/ }).textContent()) === "Problems2");
  await page.screenshot({ path: `${OUT}/01-problems.png` });

  // ------------------------------------------------------------ completion
  await content.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("shapes.", { delay: 60 });
  const offered = await until(async () => (await popup.count()) && /area/.test(await popup.textContent()));
  results.timings.completion_ms = offered;
  const names = await popup.locator(".cm-completionLabel").allTextContents().catch(() => []);
  check("Typing completes names of another file of the workspace", names.includes("area") && names.includes("Circle"), `${names.slice(0, 6).join(", ")}, after ${offered} ms`);
  await page.keyboard.type("ar", { delay: 60 });
  const info = host.locator(".cm-completionInfo");
  await until(async () => (await info.count()) && /Size of a rectangle/.test(await info.textContent()));
  check("with the signature and documentation of the one that is selected", /def area/.test((await info.locator("pre").textContent().catch(() => "")) ?? "") && /Size of a rectangle/.test((await info.textContent()) ?? ""), (await info.textContent().catch(() => "")).slice(0, 160));
  await page.screenshot({ path: `${OUT}/02-completion.png` });
  await page.keyboard.press("Enter");
  check("Enter inserts it", await until(async () => /^shapes\.area/m.test(await editorText()), 5000), (await editorText()).split("\n").at(-1));
  await page.keyboard.press("Escape");

  // ------------------------------------------------------------ hover
  const spot = await place(4, "area");
  await page.mouse.move(spot.x - 200, spot.y + 200);
  await page.mouse.move(spot.x, spot.y, { steps: 5 });
  const tip = host.locator(".cm-tooltip-hover .cm-lsp-documentation").first();
  await until(async () => (await tip.count()) && /Size of a rectangle/.test(await tip.textContent()));
  const hover = (await tip.textContent().catch(() => "")) ?? "";
  check("Hover shows the signature and the documentation", /def area/.test(hover) && /height: float/.test(hover) && /Size of a rectangle/.test(hover), hover.slice(0, 160));
  // Line 4 has little room above it, and the editor cuts off what sticks out.
  const [frame, signature] = [await host.boundingBox(), await tip.locator("pre").first().boundingBox()];
  check("and all of the signature is in view", signature && signature.y >= frame.y && signature.y + signature.height <= frame.y + frame.height, JSON.stringify({ frame, signature }));
  await page.screenshot({ path: `${OUT}/03-hover.png` });
  await page.waitForTimeout(500);
  const unsafe = await ide.locator(".cm-tooltip script, .cm-tooltip img, .cm-tooltip [onerror]").count();
  const mark = await page.evaluate(() => window.__ks_mark ?? null);
  check("Nothing in the documentation ran or called out", mark === null && unsafe === 0 && calledOut.length === 0, JSON.stringify({ mark, unsafe, calledOut }));

  // ------------------------------------------------------------ definition
  await clickWord(4, "area");
  await page.keyboard.press("F12");
  check("F12 goes to the definition in the other file", await until(async () => (await front()) === "shapes.py" && (await at()) === "4:5"), `${await front()} ${await at()}`);
  await tab("main.py");
  const target = await place(4, "area");
  await page.keyboard.down("Control");
  await page.mouse.click(target.x, target.y);
  await page.keyboard.up("Control");
  check("and so does Ctrl+click", await until(async () => (await front()) === "shapes.py" && (await at()) === "4:5"), `${await front()} ${await at()}`);
  await tab("main.py");
  await clickWord(1, "os");
  await page.keyboard.press("F12");
  const outside = await toasted(/^Defined outside the workspace: \/.*os.*\.pyi?/);
  check("A definition outside the workspace is named, not opened", outside && (await ide.locator(".ks-tab", { hasText: /\.py/ }).count()) === 2, (await ide.locator(".ks-toast").allTextContents()).join(" | "));

  // ------------------------------------------------------------ unsaved text
  await tab("shapes.py");
  await content.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n\ndef perimeter(width: float, height: float) -> float:\n    return 2 * (width + height)\n");
  await tab("main.py");
  await content.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("\nshapes.per", { delay: 60 });
  check("Completion knows what was typed in the other file and not saved", await until(async () => (await popup.count()) && /perimeter/.test(await popup.textContent())), await popup.textContent().catch(() => ""));
  await page.keyboard.press("Escape");

  // ------------------------------------------------------------ at rest
  await page.waitForTimeout(3000);
  traffic.length = 0;
  await page.waitForTimeout(12000);
  check("With nothing typed, neither the page nor the server says anything", traffic.length === 0, `${traffic.length} messages in 12 s ${traffic.slice(0, 2).join(" | ")}`);

  // ------------------------------------------------------------ the process
  const running = await servers();
  const line = await running.allTextContents();
  check("The Processes panel lists one server", line.length === 1 && /basedpyright/.test(line[0]), line.join(" | "));
  await page.screenshot({ path: `${OUT}/04-processes.png` });
  await running.getByRole("button", { name: "Stop", exact: true }).click();
  check("Stopping it there is reported, with the way to start it again", await toasted(/basedpyright has stopped: .*Restart the Python language server/), (await ide.locator(".ks-toast").allTextContents()).join(" | "));
  check("and only the linter's problems are left", await until(async () => (await underlined()) === "undefined_name", 5000), await underlined());
  await page.waitForTimeout(1500);
  check("It does not start again by itself", (await (await servers()).count()) === 0);
  await content.click();
  await page.keyboard.press("Control+Shift+P");
  const command = ide.locator(".ks-palette input");
  await command.fill("restart the python");
  await command.press("Enter");
  check("The command starts it again, with the open files", await until(async () => /shapes\.area\(2, 3\)/.test(await underlined()), 40000), await underlined());

  // ------------------------------------------------------------ the page, the setting
  await page.reload();
  await launch();
  await open("main.py");
  const again = await until(async () => /shapes\.area\(2, 3\)/.test(await underlined()), 40000);
  check("After the page is loaded again the same server helps", again && (await (await servers()).count()) === 1, `${await underlined()}, after ${again} ms`);
  await setting(SERVER_ON, false);
  check("Turned off in Settings, it is stopped and its problems are gone",
    (await until(async () => (await underlined()) === "undefined_name", 5000)) && (await (await servers()).count()) === 0, await underlined());
  await setting(SERVER_ON, true);
  check("Turned on again, it is back", await until(async () => /shapes\.area\(2, 3\)/.test(await underlined()), 40000));
  await setting("Autosave", true);

  const errors = consoleErrors.filter((e) => !/favicon|Failed to load resource/.test(e));
  check("No errors in the browser console", errors.length === 0, errors.slice(0, 3).join(" | "));
} catch (e) {
  check("Run completed", false, String(e?.stack ?? e));
  await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => {});
} finally {
  await browser.close();
  results.finished = new Date().toISOString();
  writeFileSync(`${OUT}/results.json`, JSON.stringify(results, null, 2));
  const failed = results.checks.filter((c) => !c.ok);
  console.log(`\n${results.checks.length - failed.length}/${results.checks.length} checks passed`);
  process.exit(failed.length ? 1 : 0);
}
