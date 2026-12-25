// A kernel subshell for the IDE's own widget comm.
//
// A notebook kernel handles widget (comm) messages on its main shell, behind
// whatever cell is running, unless the page addresses them to a subshell: a
// second execution thread in the kernel. JupyterLab 4.4 to 4.6 did that for
// every widget. JupyterLab 4.7 stopped by default, because some widgets'
// handlers are not safe to run beside a cell, and terminal input then waited
// for a busy cell to finish. The IDE's handler only moves messages between the
// browser and the runtime and has always run beside cells, so the IDE asks for
// a subshell for its own comm. The host's setting and every other widget are
// left as they are.

import type { WidgetModel } from "./transport";

/** Attempts in progress, by comm id. */
const starting = new Map<string, Promise<boolean>>();

/**
 * Resolves once this widget's messages go to a kernel subshell of its own,
 * with true if this call's attempt had to open one. Resolves at once, with
 * false, where there is nothing to do: a host without this API (Colab, Kaggle,
 * VS Code, JupyterLab before 4.4), a kernel without subshells, or a host that
 * already sends the widget's messages to a subshell. It stays pending for as
 * long as the kernel does not answer.
 */
export function ownSubshell(model: WidgetModel): Promise<boolean> {
  const id = model.get("comm_id");
  const manager = model.widget_manager;
  if (typeof id !== "string" || !id || typeof manager?.get_model !== "function") return Promise.resolve(false);
  let attempt = starting.get(id);
  if (!attempt) {
    // Views of one widget that render together share the attempt, so they
    // still mount in the order they were rendered.
    attempt = open(manager, id)
      .catch(() => false)
      .finally(() => starting.delete(id));
    starting.set(id, attempt);
  }
  return attempt;
}

async function open(manager: any, id: string): Promise<boolean> {
  // @jupyter-widgets/base wraps the comm; jsServicesComm is the CommHandler
  // of @jupyterlab/services, which owns the comm's subshell.
  const comm = (await manager.get_model(id))?.comm?.jsServicesComm;
  const kernel = manager.kernel;
  if (comm?.commsOverSubshells !== "disabled" || !kernel) return false;
  await kernel.info;
  if (!kernel.supportsSubshells) return false;
  comm.commsOverSubshells = "perComm";
  await comm.subshellStarted;
  return true;
}
