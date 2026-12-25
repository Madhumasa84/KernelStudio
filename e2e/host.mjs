// What differs between the notebook applications the browser suites run in:
// JupyterLab (the default), Jupyter Notebook 7, and JupyterLab served by
// JupyterHub. scripts/e2e-run.sh starts each of them and sets:
//
//   E2E_HOST       lab | notebook | hub
//   JUPYTER_URL    the Jupyter server, without a trailing slash. Behind
//                  JupyterHub that is the user's server: http://host/user/NAME
//   JUPYTER_TOKEN  a token that server's REST API accepts
//   HUB_USER       hub only: the user the page signs in as, with the token
//                  as password (default: demo)

export const HOST = process.env.E2E_HOST ?? "lab";
export const SERVER = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
export const TOKEN = process.env.JUPYTER_TOKEN ?? "";
export const HOST_NAME = { lab: "JupyterLab", notebook: "Jupyter Notebook 7", hub: "JupyterLab on JupyterHub" }[HOST];
if (!HOST_NAME) throw new Error(`E2E_HOST must be lab, notebook or hub, not ${HOST}`);

// Each page's open connections to its kernel that have carried a message
// from it. See kernelIdle.
const kernelSockets = new WeakMap();

/** Opens demo.ipynb in `page` and waits for its cells. */
export async function openNotebook(page) {
  if (!kernelSockets.has(page)) {
    const open = new Set();
    kernelSockets.set(page, open);
    page.on("websocket", (ws) => {
      if (!/\/api\/kernels\/[^/]+\/channels/.test(ws.url())) return;
      ws.once("framereceived", () => open.add(ws));
      ws.once("close", () => open.delete(ws));
    });
  }
  if (HOST === "hub") {
    // No token in the address: a hub user's browser has the hub's cookies.
    await page.goto(`${SERVER}/lab/tree/demo.ipynb`);
    const name = page.locator('input[name="username"]');
    const cell = page.locator(".jp-Notebook .jp-Cell").first();
    await name.or(cell).first().waitFor({ timeout: 60000 });
    if (await name.isVisible()) {
      await name.fill(process.env.HUB_USER ?? "demo");
      await page.locator('input[name="password"]').fill(TOKEN);
      await page.locator('input[name="password"]').press("Enter");
    }
  } else {
    await page.goto(`${SERVER}${HOST === "notebook" ? "/notebooks" : "/lab/tree"}/demo.ipynb?token=${TOKEN}`);
  }
  await page.locator(".jp-Notebook .jp-Cell").first().waitFor({ timeout: 60000 });
}

/**
 * Resolves when the page has its kernel and that kernel is idle. A cell run
 * before that can stay queued, or be answered with a "Select Kernel" dialog.
 *
 * JupyterLab's status bar says so. Notebook 7 has no status bar, and the
 * indicator in its toolbar reads "idle" before the page has a kernel at
 * all: there, wait for the page's own kernel connection first.
 */
export async function kernelIdle(page, timeout = 90000) {
  const stuck = () => {
    throw new Error(`${HOST_NAME} never reported the kernel as idle (kernel start problem, before KernelStudio runs)`);
  };
  if (HOST !== "notebook") {
    await page.waitForFunction(() => /\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent ?? ""), null, { timeout }).catch(stuck);
    return;
  }
  for (const deadline = Date.now() + timeout; !kernelSockets.get(page)?.size; await new Promise((r) => setTimeout(r, 100))) {
    if (Date.now() > deadline) stuck();
  }
  await page.waitForFunction(
    () => document.querySelector(".jp-Notebook-ExecutionIndicator")?.getAttribute("data-status") === "idle", null, { timeout },
  ).catch(stuck);
}

/**
 * A page error that the notebook application raises by itself. Notebook
 * 7.7.0 throws this while it loads its settings, before any cell has run.
 */
export function hostError(text) {
  return HOST === "notebook" && /Cannot read properties of undefined \(reading 'schema'\)/.test(text);
}

/**
 * Rules that Kaggle's notebook page has for bare elements, from the live
 * session of 2026-12-25 (docs/KAGGLE_VALIDATION.md). The two `button` rules
 * and the reset's declarations are as recorded. Of the reset's selectors
 * only the start was recorded (up to `pre`): the rest of the list, and the
 * rule for lists, are those of the common reset that begins the same way.
 */
export const KAGGLE_PAGE_STYLES = `
html, body, div, span, applet, object, iframe, h1, h2, h3, h4, h5, h6, p, blockquote, pre,
a, abbr, acronym, address, big, cite, code, del, dfn, em, img, ins, kbd, q, s, samp,
small, strike, strong, sub, sup, tt, var, b, u, i, center, dl, dt, dd, ol, ul, li,
fieldset, form, label, legend, table, caption, tbody, tfoot, thead, tr, th, td,
article, aside, canvas, details, embed, figure, figcaption, footer, header, hgroup,
menu, nav, output, ruby, section, summary, time, mark, audio, video {
  font-size: 100%; font-style: inherit; font-variant: inherit; font-weight: inherit; vertical-align: baseline;
  border: 0; margin: 0; padding: 0; font-family: inherit;
}
ol, ul { list-style: none; }
button {
  border-radius: 18px; cursor: pointer; font-family: "Google Sans Flex", sans-serif; font-style: normal; font-weight: 400;
  font-size: 14px; line-height: 20px; margin: 4px; height: 28px; padding: 0 16px; transition: all 0.3s ease; width: fit-content;
}
button:first-child { margin-left: 0; }
`;

/**
 * Adds `css` to the notebook page for a moment and returns what that changed
 * in the IDE: one line for each element under .ks-root whose box or text
 * style is no longer what it was, and [] when the page's rules stayed out.
 */
export async function restyledByPage(page, css = KAGGLE_PAGE_STYLES) {
  const measure = () => page.evaluate(() => {
    const root = document.querySelector(".ks-root"), at = root.getBoundingClientRect();
    const props = ["marginTop", "marginRight", "marginBottom", "marginLeft", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
      "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth", "borderTopLeftRadius", "borderBottomRightRadius",
      "fontFamily", "fontSize", "fontWeight", "fontStyle", "lineHeight", "verticalAlign", "listStyleType", "transitionDuration", "cursor"];
    // Drawings are placed by their own attributes; their outer element is measured like any other.
    return [...root.querySelectorAll("*")].filter((e) => e.tagName === "svg" || !e.closest("svg")).map((e) => {
      const style = getComputedStyle(e), box = e.getBoundingClientRect();
      // The status bar's figures change by themselves, and move what is beside them.
      const place = e.closest(".ks-status") || !(box.width || box.height) ? "" : [box.x - at.x, box.y - at.y, box.width, box.height].map((v) => Math.round(v * 10) / 10).join(" ");
      return {
        name: `<${e.tagName.toLowerCase()}${e.classList.length ? ` class="${[...e.classList].join(" ")}"` : ""}>`,
        text: e.childElementCount ? "" : (e.textContent ?? "").slice(0, 40),
        place,
        style: props.map((p) => [p, style[p]]),
      };
    });
  });
  // The IDE also changes by itself (a message goes away, a figure is refreshed).
  // That shows in one measurement, and a rule that reaches in shows in all.
  let lines = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = await measure();
    const added = await page.addStyleTag({ content: css });
    // Longer than the transition that Kaggle's rule gives a button.
    await page.waitForTimeout(600);
    const after = await measure();
    await added.evaluate((e) => e.remove());
    lines = [];
    if (before.length !== after.length || before.some((x, i) => x.name !== after[i].name)) {
      lines.push("the IDE's elements changed while they were measured");
    } else {
      before.forEach((x, i) => {
        const y = after[i], changed = [];
        if (x.text !== y.text) return;
        if (x.place !== y.place) changed.push(`box ${x.place || "none"} -> ${y.place || "none"}`);
        x.style.forEach(([p, v], k) => { if (v !== y.style[k][1]) changed.push(`${p} ${v} -> ${y.style[k][1]}`); });
        if (changed.length) lines.push(`${x.name}${x.text ? ` ${JSON.stringify(x.text)}` : ""}: ${changed.join(", ")}`);
      });
    }
    if (!lines.length) break;
    await page.waitForTimeout(700);
  }
  return lines;
}

/**
 * The boxes around the IDE, inside its notebook cell, whose content is wider
 * than they are: each of them shows a scrollbar under the IDE.
 */
export function scrollsSideways(page) {
  return page.evaluate(() => {
    const found = [];
    for (let e = document.querySelector(".ks-root").parentElement; e && !e.classList.contains("jp-Cell"); e = e.parentElement) {
      if (e.scrollWidth > e.clientWidth && getComputedStyle(e).overflowX !== "visible") found.push(`${e.className}: ${e.scrollWidth} in ${e.clientWidth}`);
    }
    return found;
  });
}
