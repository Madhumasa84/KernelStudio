// Local lifecycle regression only. No provider compatibility inference.
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
const { JSDOM } = createRequire(new URL("../frontend/package.json", import.meta.url))("jsdom");

/** Runs the loader with `module` as the frontend, in an output attached after it started. */
async function mount(module) {
  const { window } = new JSDOM('<div class="ks-kaggle"><div class="ks-in"><input></div><span class="ks-out"></span><span class="ks-status"></span><span class="ks-wake"></span></div>');
  const { document, MutationObserver, Event } = window;
  const element = document.createElement("div");
  const box = document.querySelector(".ks-kaggle");
  const source = await readFile(new URL("../python/kernelstudio/_kaggle.js", import.meta.url), "utf8");
  // Node supports data module imports but cannot import browser blob URLs.
  const urls = { createObjectURL: () => "data:text/javascript," + encodeURIComponent(module), revokeObjectURL() {} };
  const run = new Function("element", "document", "MutationObserver", "Event", "URL",
    "return (" + source.trim().slice(0,-1).replace("/*CONFIG*/", JSON.stringify({ js: module, css: "", limit: 500 })) + ")");
  const mounted = run(element, document, MutationObserver, Event, urls);
  box.append(element);
  await mounted;
  return { window, box, element };
}

test("Kaggle output can execute before its controls attach", async () => {
  const { window, box, element } = await mount('export function render({model}) { model.send({k:"hello"}); }');
  const input = box.querySelector("input");
  const request = input.value;
  box.querySelector(".ks-out").textContent = "[1,null,[]]";
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(request, '[1,{"k":"hello"},[]]');
  // The frame and its reply are cleared from the widgets once the link is quiet.
  assert.equal(input.value, request);
  await new Promise(resolve => setTimeout(resolve, 320));
  assert.equal(input.value, "");
  box.querySelector(".ks-status").textContent = "closed";
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(element.textContent, "Workspace closed.");
  window.close();
});

test("An asynchronous render is awaited and cleaned up when the workspace closes", async () => {
  // The IDE's render waits for the host before mounting (frontend/src/lib/subshell.ts).
  const { window, box } = await mount(
    'export default { async render({model}) { await null; model.send({k:"hello"}); return () => { globalThis.ksCleanedUp = true; }; } }');
  assert.equal(box.querySelector("input").value, '[1,{"k":"hello"},[]]');
  box.querySelector(".ks-status").textContent = "closed";
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(globalThis.ksCleanedUp, true);
  window.close();
});

test("One frame travels at a time, timed, and the widgets are cleared only when the link is quiet", async () => {
  const { window, box } = await mount(
    'export function render({model}) { globalThis.ksModel = model; globalThis.ksGot = []; model.on("msg:custom", m => globalThis.ksGot.push(m)); }');
  const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
  const input = box.querySelector("input");
  const written = [];
  input.addEventListener("input", () => written.push(input.value));
  const reply = async (seq, msg = null) => { box.querySelector(".ks-out").textContent = JSON.stringify([seq, msg, []]); await tick(); };
  const model = globalThis.ksModel;

  model.send({ k: "a" });
  model.send({ k: "b" });
  assert.deepEqual(written, ['[1,{"k":"a"},[]]']);
  await tick(30);
  await reply(1, { k: "batch", msgs: [] });
  assert.deepEqual(globalThis.ksGot, [{ k: "batch", msgs: [] }]);
  // The second frame went at once, with how long the first one waited and took.
  assert.equal(written.length, 2);
  const [seq, msg, buffers, timing] = JSON.parse(written[1]);
  assert.deepEqual([seq, msg, buffers], [2, { k: "b" }, []]);
  assert.equal(timing[0], 1);
  assert.ok(timing[1] >= 0 && timing[1] < 20, `queue wait ${timing[1]}`);
  assert.ok(timing[2] >= 25 && timing[2] < 500, `round trip ${timing[2]}`);
  // A frame that follows a reply closely is not held up by a clearing write.
  await reply(2);
  await tick(100);
  model.send({ k: "c" });
  assert.equal(written.length, 3);
  assert.equal(JSON.parse(written[2])[3][0], 2);
  await reply(3);
  // A reply for another frame is not taken for this one's.
  model.send({ k: "d" });
  await reply(3, { k: "stale" });
  assert.equal(globalThis.ksGot.length, 1);
  await reply(4);
  assert.ok(!written.includes(""));
  await tick(320);
  assert.equal(written.at(-1), "");
  assert.equal(written.filter(v => v === "").length, 1);
  // Python raising its counter is passed on as a wake-up, not as a reply.
  box.querySelector(".ks-wake").textContent = "1";
  await tick();
  assert.deepEqual(globalThis.ksGot.at(-1), { k: "wake" });
  assert.equal(written.at(-1), "");
  // A frame that would pass the limit with its timing goes without it.
  model.send({ k: "pad", pad: "x".repeat(470) });
  assert.equal(JSON.parse(written.at(-1)).length, 3);
  // Closing clears the frame that was still waiting for its reply.
  box.querySelector(".ks-status").textContent = "closed";
  await tick();
  assert.equal(written.at(-1), "");
  window.close();
});
