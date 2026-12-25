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
