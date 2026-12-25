// The editor's code tools in a real notebook: problems from the installed
// linter (ruff) as underlines and in the Problems list, Format, Format on
// Save, a file's run options with Run again, and the read-only view of a
// saved notebook.
//
//   JUPYTER_URL=http://127.0.0.1:8899 JUPYTER_TOKEN=... CHROMIUM=/path/to/chromium \
//   OUT=out node editor.mjs
//
// The Jupyter server must run in a workspace made by scripts/e2e-workspace.sh,
// from an environment that has ruff installed.

import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";
import { SERVER as URL, TOKEN, hostError, kernelIdle, openNotebook, restyledByPage } from "./host.mjs";

const OUT = path.resolve(process.env.OUT ?? "out");
mkdirSync(OUT, { recursive: true });

const results = { started: new Date().toISOString(), checks: [] };
const check = (name, ok, detail = "") => {
  results.checks.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};
const api = (p, init) => fetch(`${URL}${p}`, { ...init, headers: { Authorization: `token ${TOKEN}` } });
// A folder of its own, with the rules written down: which rules a linter
// applies by default changes from release to release.
const DIR = "codetools";
const FILE = `${DIR}/lint_demo.py`;
const write = (p, text) => api(`/api/contents/${p}`, { method: "PUT", body: JSON.stringify({ type: "file", format: "text", content: text }) });
const put = (text) => write(FILE, text);
const onDisk = async () => (await (await api(`/api/contents/${FILE}?content=1&format=text`)).json()).content;

// One unused import, two statements on a line, one undefined name. The
// emoji is one character for the linter and two for the browser: the
// underline is under the right word only if columns are converted.
const START = 'import os\ns = "😀é" ; y = undefined_name\n';
const UNFORMATTED = "x=1\ndef f( a,b ):\n  return a+b\n";
const FORMATTED = "x = 1\n\n\ndef f(a, b):\n    return a + b\n";
// Says how it was started.
const SHOW = 'import os, sys\nprint("ARGS", sys.argv[1:], "| SEED", os.environ.get("KS_SEED"), "| OPT", sys.flags.optimize, "| CWD", os.path.basename(os.getcwd()), "| END")\n';

// A saved notebook with every kind of output, and with content that would
// run or call out if the view trusted it. Each attempt would set a mark.
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
const REPORT = {
  nbformat: 4, nbformat_minor: 5,
  metadata: { kernelspec: { display_name: "Python 3 (ipykernel)", language: "python", name: "python3" }, language_info: { name: "python" } },
  cells: [
    { cell_type: "markdown", metadata: {}, attachments: { "fig.png": { "image/png": PNG } },
      source: ["# Results\n", "\n", "<script>window.__ks_mark = 'markdown'</script>\n", "\n", "Accuracy **0.93**.\n", "\n", "![pasted](attachment:fig.png)"] },
    { cell_type: "code", metadata: {}, execution_count: 2, source: "import math\nprint(math.pi)",
      outputs: [
        { output_type: "stream", name: "stdout", text: ["3.141592653589793\n"] },
        { output_type: "execute_result", execution_count: 2, metadata: {}, data: {
          "text/plain": "   col\n0   42",
          "text/html": '<table border="1" class="dataframe"><tr><th>col</th></tr><tr><td>42</td></tr></table><script>window.__ks_mark = "html"</script>'
            + '<img src="https://tracker.invalid/p.png" onerror="window.__ks_mark = \'onerror\'"><a href="javascript:window.__ks_mark=\'link\'">details</a>',
        } },
        { output_type: "display_data", metadata: {}, data: { "image/png": PNG, "text/plain": "<Figure size 640x480 with 1 Axes>" } },
        { output_type: "display_data", metadata: {}, data: {
          "image/svg+xml": '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20" onload="window.__ks_mark = \'svg\'"><script>window.__ks_mark = "svg-script"</script><rect width="40" height="20" fill="red"/></svg>',
        } },
        { output_type: "error", ename: "ValueError", evalue: "bad value", traceback: ["\u001b[0;31mValueError\u001b[0m: bad value"] },
      ] },
  ],
};

for (const s of await (await api("/api/sessions")).json()) await api(`/api/sessions/${s.id}`, { method: "DELETE" });
{
  const nb = await (await api("/api/contents/demo.ipynb?content=1")).json();
  for (const c of nb.content.cells) if (c.cell_type === "code") Object.assign(c, { outputs: [], execution_count: null });
  nb.content.cells[0].source = "import kernelstudio\nstudio = kernelstudio.launch(height=760)";
  await api("/api/contents/demo.ipynb", { method: "PUT", body: JSON.stringify({ type: "notebook", format: "json", content: nb.content }) });
  await api(`/api/contents/${DIR}`, { method: "PUT", body: JSON.stringify({ type: "directory" }) });
  await write(`${DIR}/ruff.toml`, '[lint]\nselect = ["F401", "F821", "E702"]\n');
  await put(START);
  await write(`${DIR}/show.py`, SHOW);
  await write(`${DIR}/report.ipynb`, JSON.stringify(REPORT));
}

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const ctx = await browser.newContext({ viewport: { width: 1500, height: 1000 }, colorScheme: "dark", deviceScaleFactor: 1 });
const page = await ctx.newPage();
const consoleErrors = [];
// What a notebook's content must never cause: a dialog, or a request to its own address.
const dialogs = [];
const calledOut = [];
page.on("dialog", (d) => {
  // The notebook page asks before it is left with unsaved changes: leave.
  if (d.type() === "beforeunload") return void d.accept().catch(() => {});
  dialogs.push(d.message());
  void d.dismiss().catch(() => {});
});
page.on("request", (r) => { if (r.url().includes("tracker.invalid")) calledOut.push(r.url()); });
page.on("console", (m) => { if (m.type() === "error") consoleErrors.push(m.text()); });
page.on("pageerror", (e) => { if (!hostError(String(e))) consoleErrors.push(String(e)); });

const ide = page.locator(".ks-root").last();
const content = ide.locator(".ks-cm-host .cm-content");
const editorText = () => page.evaluate(() => [...document.querySelectorAll(".ks-root .ks-cm-host .cm-line")].map((l) => l.textContent).join("\n"));
const underlined = (kind) => page.evaluate((k) => [...document.querySelectorAll(`.ks-root .ks-cm-host .cm-lintRange-${k}`)].map((e) => e.textContent), kind);
const statusText = () => ide.locator(".ks-status").textContent();
const until = async (what, timeout = 15000) => {
  for (const t0 = Date.now(); Date.now() - t0 < timeout; await page.waitForTimeout(100)) if (await what()) return true;
  return false;
};
/** Replace the whole buffer, as one paste would. */
async function setText(text) {
  await content.click();
  await page.keyboard.press("Control+a");
  await page.keyboard.insertText(text);
  await until(async () => (await editorText()) === text.replace(/\n$/, "\n"), 5000);
}
async function saveNow() {
  await content.click();
  await page.keyboard.press("Control+s");
  await ide.locator(".ks-toast.success", { hasText: "Saved lint_demo.py" }).last().waitFor({ timeout: 15000 });
}
async function setting(label, on) {
  const box = ide.getByLabel(label, { exact: true });
  // The Settings button closes the panel when it is already showing.
  if (!(await box.isVisible())) await ide.getByRole("button", { name: "Settings", exact: true }).click();
  await box.waitFor({ timeout: 10000 });
  if ((await box.isChecked()) !== on) await box.click();
  // Settings are stored half a second after the last change.
  await page.waitForTimeout(900);
}

try {
  await openNotebook(page);
  await page.waitForTimeout(1000);
  await page.keyboard.press("Control+b").catch(() => {});
  await kernelIdle(page);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
  await ide.waitFor({ timeout: 60000 });
  await ide.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });

  // Saves are explicit in this run, so that what is on disk is known.
  await setting("Autosave", false);
  await setting("Format on Save (ruff or black, rustfmt)", false);
  await setting("Check Python files for problems (ruff)", true);
  // This suite is about the linter: e2e/lsp.mjs has both.
  await setting("Use a Python language server (basedpyright, pylsp or jedi-language-server)", false);

  // ------------------------------------------------------------ problems
  await ide.getByRole("button", { name: "Explorer", exact: true }).click();
  const tree = ide.locator(".ks-tree");
  await tree.getByText(DIR, { exact: true }).first().click();
  await tree.getByText("lint_demo.py", { exact: true }).first().click();
  await content.waitFor();
  const found = await until(async () => (await underlined("error")).length > 0, 20000);
  const note = found ? "" : await ide.locator(".ks-output").textContent().catch(() => "");
  check("Opening a Python file underlines what the linter found", found, found ? `error: ${JSON.stringify(await underlined("error"))}, warning: ${JSON.stringify(await underlined("warning"))}` : `no underline; is ruff installed in the server's environment? ${note}`);
  check("The underline is under the right word, after an emoji", (await underlined("error")).join("") === "undefined_name" && (await underlined("warning")).join(" ") === "os ;");

  const status = ide.getByRole("button", { name: /errors, .* warnings: show problems/ });
  check("The status bar counts errors and warnings", (await status.getAttribute("aria-label")) === "1 errors, 2 warnings: show problems", (await status.getAttribute("aria-label")) ?? "");
  await status.click();
  const rows = ide.locator(".ks-problems .ks-problem");
  await rows.first().waitFor({ timeout: 5000 });
  const listed = await rows.allTextContents();
  check("The Problems tab lists them in order with rule and place, by the project's own rules",
    listed.length === 3 && /`os` imported but unused.*F401 · Ln 1, Col 8/.test(listed[0]) && /Undefined name `undefined_name`.*F821 · Ln 2, Col 16/.test(listed[2])
      && (await ide.getByRole("tab", { name: /Problems/ }).textContent()) === "Problems3",
    listed.join(" | "));
  await page.screenshot({ path: `${OUT}/01-problems.png` });
  // On Kaggle each row of this list had the page's margin, and the list a scrollbar.
  let restyled = await restyledByPage(page);
  check("A page's rules for bare elements, Kaggle's, change nothing in the editor and the Problems list", restyled.length === 0, restyled.length ? `${restyled.length} elements, first: ${restyled.slice(0, 3).join(" | ")}`.slice(0, 700) : "");

  await rows.nth(2).click();
  // The editor counts the emoji as two, so the same place is column 17 there.
  const there = await until(async () => /Ln 2, Col 17/.test(await statusText()), 5000);
  check("A problem's row puts the cursor on it", there && (await page.evaluate(() => document.activeElement?.closest(".cm-content") != null)), await statusText());

  await ide.locator(".ks-cm-host .cm-lintRange-error").first().hover();
  const tip = ide.locator(".cm-tooltip .cm-diagnostic").first();
  const hovered = await tip.waitFor({ timeout: 5000 }).then(() => true, () => false);
  check("Hovering an underline shows the message", hovered && /Undefined name `undefined_name` \(F821\)/.test((await tip.textContent()) ?? ""), hovered ? (await tip.textContent()) ?? "" : "no tooltip");
  await page.mouse.move(5, 5);

  await setText("import os\nprint(os.name)\n");
  await saveNow();
  const cleared = await until(async () => (await ide.locator(".ks-cm-host .cm-lintRange").count()) === 0 && (await ide.getByRole("tab", { name: /Problems/ }).textContent()) === "Problems");
  check("Saving a corrected file clears its problems", cleared && (await onDisk()) === "import os\nprint(os.name)\n", `${await ide.locator(".ks-problems").textContent()}`);

  // ------------------------------------------------------------ format
  await setText(UNFORMATTED);
  await saveNow();
  await ide.getByRole("button", { name: "Format", exact: true }).click();
  const formatted = await until(async () => (await editorText()) === FORMATTED);
  check("Format rewrites the buffer with the installed formatter", formatted, JSON.stringify(await editorText()));
  check("and writes nothing: the file on disk is as it was saved", (await onDisk()) === UNFORMATTED && (await ide.locator(".ks-tab.active.dirty").count()) === 1, JSON.stringify(await onDisk()));
  await content.click();
  await page.keyboard.press("Control+z");
  check("Format is one step to undo", await until(async () => (await editorText()) === UNFORMATTED, 5000), JSON.stringify(await editorText()));

  // ------------------------------------------------------------ format on save
  await setting("Format on Save (ruff or black, rustfmt)", true);
  await saveNow();
  // The file is on disk a moment before the IDE has the reply and marks the tab as saved.
  const savedFormatted = await until(async () => (await onDisk()) === FORMATTED && (await editorText()) === FORMATTED && (await ide.locator(".ks-tab.active.dirty").count()) === 0);
  check("With Format on Save, Save writes the formatted text", savedFormatted, JSON.stringify(await onDisk()));

  await setting("Autosave", true);
  await setText(UNFORMATTED);
  const autosaved = await until(async () => (await onDisk()) === UNFORMATTED, 10000);
  await page.waitForTimeout(1500);
  check("Autosave writes what was typed and never formats", autosaved && (await editorText()) === UNFORMATTED && (await onDisk()) === UNFORMATTED, JSON.stringify(await onDisk()));
  await setting("Autosave", false);

  await setText("def f(:\n");
  await saveNow();
  const broken = await until(async () => (await underlined("error")).length > 0 || (await ide.locator(".ks-cm-host .cm-lintPoint-error").count()) > 0);
  await ide.getByRole("tab", { name: "Output", exact: true }).click();
  const said = (await ide.locator(".ks-output").textContent()) ?? "";
  check("A file the formatter cannot parse is saved as typed, and the reason is in Output",
    (await onDisk()) === "def f(:\n" && /lint_demo\.py was saved without formatting: ruff could not format lint_demo\.py: error: Failed to parse lint_demo\.py:1:7/.test(said), said.slice(-300));
  // A notebook kernel tells child programs to colour their output.
  check("The formatter's message is plain text, without colour codes", !said.includes("\x1b"), JSON.stringify(said.slice(-200)));
  check("and its syntax error is a problem", broken && /^[1-9]\d* errors/.test((await status.getAttribute("aria-label")) ?? ""), (await status.getAttribute("aria-label")) ?? "");
  await page.screenshot({ path: `${OUT}/02-syntax-error.png` });

  // ------------------------------------------------------------ lint off
  await setting("Check Python files for problems (ruff)", false);
  const off = await until(async () => (await ide.locator(".ks-cm-host .cm-lintRange, .ks-cm-host .cm-lintPoint").count()) === 0 && (await status.count()) === 0);
  await ide.getByRole("tab", { name: /Problems/ }).click();
  check("Turning the check off clears what it found", off && /turned off in Settings/.test((await ide.locator(".ks-problems").textContent()) ?? ""));
  await setting("Check Python files for problems (ruff)", true);
  check("Turning it on checks the open files again", await until(async () => (await status.count()) === 1));

  // ------------------------------------------------------------ run options
  const termText = () => page.evaluate(() => [...document.querySelectorAll(".ks-root .ks-term-pane .xterm-rows")].map((e) => e.textContent).join("\n").replace(/\u00a0/g, " "));
  const runs = () => ide.locator(".ks-term-item").count();
  const ran = (count, re) => until(async () => (await runs()) === count && re.test(await termText()), 30000);
  const said2 = async () => (await termText()).replace(/\s+$/, "").slice(-160);
  const toolbar = ide.locator(".ks-editor-toolbar");
  const options = ide.locator(".ks-run-options");
  const before = await runs();
  // An activity's button closes the sidebar when that activity is showing.
  const showExplorer = async () => {
    if (!(await tree.isVisible())) await ide.getByRole("button", { name: "Explorer", exact: true }).click();
    await tree.waitFor({ timeout: 10000 });
    if (!(await tree.getByText("show.py", { exact: true }).first().isVisible())) await tree.getByText(DIR, { exact: true }).first().click();
  };

  await showExplorer();
  await tree.getByText("show.py", { exact: true }).first().click();
  await until(async () => (await editorText()).startsWith("import os, sys"));
  await toolbar.getByRole("button", { name: "Run", exact: true }).click();
  check("Run starts a file without arguments, in the file's folder", await ran(before + 1, /ARGS \[\] \| SEED None \| OPT 0 \| CWD codetools \| END/), await said2());

  await toolbar.getByRole("button", { name: /^Run options/ }).click();
  await options.getByLabel("Arguments").fill('--epochs 3 "two words" $HOME');
  await options.getByLabel("Environment").fill("KS_SEED=7");
  await options.getByLabel("Working folder").fill("project");
  await options.getByLabel("Arguments").press("Enter");
  check("Run options: arguments, environment and working folder reach the program as typed",
    await ran(before + 2, /ARGS \['--epochs', '3', 'two words', '\$HOME'\] \| SEED 7 \| OPT 0 \| CWD project \| END/), await said2());

  await options.getByLabel("Interpreter").fill("python -O");
  await options.getByRole("button", { name: "Run", exact: true }).click();
  check("and the interpreter is the command that was given", await ran(before + 3, /SEED 7 \| OPT 1 \| CWD project \| END/), await said2());

  await options.getByLabel("Environment").fill("KS_SEED");
  check("What is wrong with the options is said in the form, and Run waits for it",
    (await options.getByRole("alert").textContent()) === '"KS_SEED" is not NAME=value' && (await options.getByRole("button", { name: "Run", exact: true }).isDisabled()));
  await options.getByLabel("Environment").fill("KS_SEED=7");
  await page.screenshot({ path: `${OUT}/03-run-options.png` });

  await ide.locator(".ks-tab", { hasText: "lint_demo.py" }).click();
  await content.click();
  await page.keyboard.press("Control+Shift+F5");
  check("Run again repeats the last run while another file is in front",
    (await ran(before + 4, /SEED 7 \| OPT 1 \| CWD project \| END/)) && /lint_demo\.py/.test((await ide.locator(".ks-tab.active").textContent()) ?? ""), await said2());
  await ide.getByRole("button", { name: `Run ${DIR}/show.py again` }).click();
  check("A run's terminal has a button that runs it again", await ran(before + 5, /SEED 7 \| OPT 1 \| CWD project \| END/), await said2());

  // The options are stored half a second after the last change. A page
  // that is loaded again starts with nothing but what the runtime kept.
  await page.waitForTimeout(1200);
  await page.reload();
  await page.locator(".jp-Notebook .jp-Cell").first().waitFor({ timeout: 60000 });
  await kernelIdle(page);
  await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
  await page.keyboard.press("Control+Enter");
  await ide.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
  await showExplorer();
  await tree.getByText("show.py", { exact: true }).first().click();
  const kept = toolbar.getByRole("button", { name: /^Run options/ });
  await kept.waitFor({ timeout: 15000 });
  const marked = await until(async () => (await kept.getAttribute("aria-pressed")) === "true", 10000);
  if (!(await options.isVisible())) await kept.click();
  check("Run options are kept with the settings: they are there when the page is loaded again",
    marked && (await options.getByLabel("Arguments").inputValue()) === '--epochs 3 "two words" $HOME' && (await options.getByLabel("Interpreter").inputValue()) === "python -O");
  const shown = await runs();
  await content.click();
  await page.keyboard.press("Control+Shift+F5");
  check("and Run again finds the last run among the listed terminals", shown >= before + 5 && (await ran(shown + 1, /SEED 7 \| OPT 1 \| CWD project \| END/)), await said2());
  await options.getByRole("button", { name: "Clear", exact: true }).click();
  check("Clear forgets a file's options", (await options.getByLabel("Arguments").inputValue()) === "" && (await kept.getAttribute("aria-pressed")) === "true" /* the form is still open */);
  await options.getByRole("button", { name: "Close run options" }).click();
  check("and the toolbar no longer marks the file", (await kept.getAttribute("aria-pressed")) === "false" && (await options.count()) === 0);
  await page.waitForTimeout(900);

  // ------------------------------------------------------------ notebook view
  // Tokens are coloured by class, in the editor and in the notebook view.
  const colours = (token, around) => page.evaluate(([t, a]) => {
    const tok = document.querySelector(t), plain = document.querySelector(a);
    return tok && plain ? [getComputedStyle(tok).color, getComputedStyle(plain).color] : null;
  }, [token, around]);
  const inEditor = await colours(".ks-root .ks-cm-host .cm-content .ks-tok-keyword", ".ks-root .ks-cm-host .cm-content");
  check("The editor colours code", !!inEditor && inEditor[0] !== inEditor[1], JSON.stringify(inEditor));

  await tree.getByText("report.ipynb", { exact: true }).first().click();
  const nb = ide.locator(".ks-notebook");
  await nb.locator(".ks-nb-cell").first().waitFor({ timeout: 20000 });
  check("A notebook opens rendered: Markdown, and the code with its count",
    (await nb.locator(".ks-nb-cell.markdown h1").textContent()) === "Results" && (await nb.locator(".ks-nb-prompt").textContent()) === "[2]:"
      && (await nb.locator(".ks-nb-code").textContent()) === "import math\nprint(math.pi)", await nb.locator(".ks-editor-toolbar").textContent());
  const inNotebook = await colours(".ks-root .ks-nb-code .ks-tok-keyword", ".ks-root .ks-nb-code");
  check("and its code is coloured like the editor's", !!inNotebook && inNotebook[0] !== inNotebook[1] && inNotebook[0] === inEditor?.[0], JSON.stringify(inNotebook));
  const texts = await nb.locator(".ks-nb-text").allTextContents();
  check("Stored text outputs are shown, an error without its colour codes", texts[0] === "3.141592653589793\n" && texts[1] === "ValueError: bad value", JSON.stringify(texts));
  const pictures = await page.evaluate(() => [...document.querySelectorAll(".ks-root .ks-notebook img")].map((i) => [i.className, i.complete && i.naturalWidth]));
  check("A table, a picture, a drawing and a pasted picture are shown",
    (await nb.locator(".ks-nb-html td").textContent()) === "42" && JSON.stringify(pictures) === JSON.stringify([["", 1], ["ks-nb-image", 1], ["ks-nb-image", 40]]), JSON.stringify(pictures));
  await page.waitForTimeout(500);
  const mark = await page.evaluate(() => window.__ks_mark ?? null);
  const unsafe = await nb.locator("script, iframe, form, [onerror], [onclick], [onload], a[href^='javascript']").count();
  check("Nothing in the file ran or called out: no script, handler, script link or remote image",
    mark === null && unsafe === 0 && dialogs.length === 0 && calledOut.length === 0, JSON.stringify({ mark, unsafe, dialogs, calledOut }));
  await page.screenshot({ path: `${OUT}/04-notebook.png` });
  restyled = await restyledByPage(page);
  check("nor in a rendered notebook: headings, lists and tables keep their look", restyled.length === 0, restyled.length ? `${restyled.length} elements, first: ${restyled.slice(0, 3).join(" | ")}`.slice(0, 700) : "");
  // JupyterLab styles preformatted text in its output areas: no border, lines broken inside words.
  const pre = await ide.locator("pre.ks-nb-code").first().evaluate((e) => { const c = getComputedStyle(e); return [c.borderTopWidth, c.wordBreak, c.fontSize]; });
  check("and the notebook page's own rules for preformatted text do not reach a code cell", pre.join(" ") === "1px normal 12px", pre.join(" "));
  await nb.getByRole("button", { name: "Open as text" }).click();
  check("Open as text opens the notebook's JSON in the editor, beside the view",
    (await until(async () => (await editorText()).startsWith('{"nbformat":4'), 10000)) && (await ide.locator(".ks-tab", { hasText: "report.ipynb" }).count()) === 2);

  // Leave the defaults for whatever runs next in this workspace.
  await setting("Format on Save (ruff or black, rustfmt)", false);
  await setting("Autosave", true);
  await setting("Use a Python language server (basedpyright, pylsp or jedi-language-server)", true);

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
