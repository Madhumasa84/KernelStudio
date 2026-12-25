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
  const wake = box?.querySelector(".ks-wake");
  const listeners = new Map();
  const queue = [];
  // `last`: [frame, ms it waited in the queue, ms until its reply], sent with the next frame.
  let dispose, timer, clearTimer, current, last, sequence = 0, queued = 0, stopped = false;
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
    clearTimeout(clearTimer);
    queue.length = 0;
    if (input) write("");
    dispose?.();
    el.textContent = reason;
  }
  function flush() {
    if (stopped || current || !queue.length) return;
    current = queue.shift();
    queued -= current.text.length;
    clearTimeout(clearTimer);
    timer = setTimeout(() => stop("Widget reply timed out. Check the last operation before running studio.show()."), 120000);
    let text = current.text;
    if (last) {
      const timed = text.slice(0, -1) + "," + JSON.stringify(last) + "]";
      if (timed.length <= config.limit) text = timed;
      last = null;
    }
    current.sent = performance.now();
    write(text);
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
      queue.push({seq, text, queued: performance.now()});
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
    // Python raised its counter: output is waiting for a frame to carry it.
    if (records.some(r => wake.contains(r.target))) emit("msg:custom", {k: "wake"}, []);
    if (!current || !output.textContent) return;
    try {
      const [seq, msg, buffers] = JSON.parse(output.textContent);
      if (seq !== current.seq) return;
      clearTimeout(timer);
      const now = performance.now();
      last = [seq, Math.round((current.sent - current.queued) * 10) / 10, Math.round((now - current.sent) * 10) / 10];
      if (msg?.k === "welcome") info = msg.info;
      if (msg) emit("msg:custom", msg, buffers.map(s => Uint8Array.from(atob(s), c => c.charCodeAt(0))));
      current = null;
      if (queue.length) flush();
      // Clear both synchronized values once the exchange has gone quiet. Not
      // at once: the notebook sends one update at a time, so a frame written
      // just after the clearing one would wait a round trip behind it.
      else clearTimer = setTimeout(() => { if (!stopped && !current && !queue.length) write(""); }, 250);
    } catch {
      stop("Invalid widget reply. Check files and run studio.show().");
    }
  });
  try {
    if (!input || !output || !status || !wake) throw new Error("controls unavailable");
    for (const node of [output, status, wake]) observer.observe(node, {subtree:true, childList:true, characterData:true});
    const url = URL.createObjectURL(new Blob([config.js], {type:"text/javascript"}));
    let module;
    try { module = await import(url); } finally { URL.revokeObjectURL(url); }
    const style = document.createElement("style");
    style.textContent = config.css;
    const host = document.createElement("div");
    el.replaceChildren(style, host);
    dispose = await (module.default || module).render({model, el:host});
    if (stopped) dispose?.();
  } catch {
    stop("Kaggle could not load the KernelStudio controls or frontend.");
  }
})(element[0] || element, /*CONFIG*/);
