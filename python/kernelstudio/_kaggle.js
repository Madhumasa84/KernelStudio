// Standard ipywidgets only. Keep selectors and transport state local to this output.
(async (el, config) => {
  // Kaggle can execute Output before attaching it to the VBox.
  for (let i = 0; i < 100 && !el.closest(".ks-kaggle")?.querySelector(".ks-in input"); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  const box = el.closest(".ks-kaggle");
  const input = box?.querySelector(".ks-in input");
  const output = box?.querySelector(".ks-out");
  const status = box?.querySelector(".ks-status");
  const listeners = new Map();
  const queue = [];
  let dispose, timer, current, sequence = 0, queued = 0, stopped = false;
  let info = {};
  const emit = (name, ...args) => listeners.get(name)?.forEach(fn => fn(...args));
  const write = value => {
    input.value = value;
    input.dispatchEvent(new Event("input", {bubbles: true}));
  };
  function stop(reason) {
    if (stopped) return;
    stopped = true;
    observer.disconnect();
    clearTimeout(timer);
    queue.length = 0;
    if (input) write("");
    dispose?.();
    el.textContent = reason;
  }
  function flush() {
    if (stopped || current || !queue.length) return;
    current = queue.shift();
    queued -= current.text.length;
    timer = setTimeout(() => stop("Widget reply timed out. Check the last operation before running studio.show()."), 120000);
    write(current.text);
  }
  function encode(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i += 16384) binary += String.fromCharCode(...bytes.subarray(i, i + 16384));
    return btoa(binary);
  }
  const model = {
    get(name) { return name === "info" ? info : config[name]; },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
    },
    off(name, fn) { listeners.get(name)?.delete(fn); },
    send(msg, callbacks, buffers = []) {
      if (stopped) return;
      const seq = ++sequence;
      const text = JSON.stringify([seq, msg, buffers.map(encode)]);
      if (queued + text.length > config.limit || queue.length >= 256) {
        stop("Widget queue full. Check files and run studio.show().");
        return;
      }
      queued += text.length;
      queue.push({seq, text});
      flush();
    },
  };
  const observer = new MutationObserver(records => {
    if (!el.isConnected) return stop("");
    if (records.some(r => status.contains(r.target))) {
      if (status.textContent === "closed") return stop("Workspace closed.");
      info = {alive: true, session: status.textContent};
      emit("change:info");
    }
    if (!current || !output.textContent) return;
    try {
      const [seq, msg, buffers] = JSON.parse(output.textContent);
      if (seq !== current.seq) return;
      clearTimeout(timer);
      if (msg?.k === "welcome") info = msg.info;
      if (msg) emit("msg:custom", msg, buffers.map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0))));
      current = null;
      if (queue.length) flush();
      else write(""); // Clear both synchronized values after the last reply.
    } catch {
      stop("Invalid widget reply. Check files and run studio.show().");
    }
  });
  try {
    if (!input || !output || !status) throw new Error("controls unavailable");
    for (const node of [output, status]) observer.observe(node, {subtree:true, childList:true, characterData:true});
    const url = URL.createObjectURL(new Blob([config.js], {type:"text/javascript"}));
    let module;
    try { module = await import(url); } finally { URL.revokeObjectURL(url); }
    const style = document.createElement("style");
    style.textContent = config.css;
    const host = document.createElement("div");
    el.replaceChildren(style, host);
    dispose = (module.default || module).render({model, el:host});
  } catch {
    stop("Kaggle could not load the KernelStudio controls or frontend.");
  }
})(element[0] || element, /*CONFIG*/);
