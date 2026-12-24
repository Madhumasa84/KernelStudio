// Local lifecycle regression only. No provider compatibility inference.
import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { test } from "node:test";
const { JSDOM } = createRequire(new URL("../frontend/package.json", import.meta.url))("jsdom");

test("Kaggle output can execute before its controls attach", async () => {
  const { window } = new JSDOM('<div class="ks-kaggle"><div class="ks-in"><input></div><span class="ks-out"></span><span class="ks-status"></span></div>');
  const { document, MutationObserver, Event } = window;
  const element = document.createElement("div");
  const box = document.querySelector(".ks-kaggle");
  const source = await readFile(new URL("../python/kernelstudio/_kaggle.js", import.meta.url), "utf8");
  // Node supports data module imports but cannot import browser blob URLs.
  const module = 'export function render({model}) { model.send({k:"hello"}); }';
  const urls = { createObjectURL: () => "data:text/javascript," + encodeURIComponent(module), revokeObjectURL() {} };
  const run = new Function("element", "document", "MutationObserver", "Event", "URL",
    "return (" + source.trim().slice(0,-1).replace("/*CONFIG*/", JSON.stringify({ js: module, css: "", limit: 500 })) + ")");
  const mounted = run(element, document, MutationObserver, Event, urls);
  box.append(element);
  await mounted;
  const input = box.querySelector("input");
  const request = input.value;
  box.querySelector(".ks-out").textContent = "[1,null,[]]";
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(request, '[1,{"k":"hello"},[]]');
  assert.equal(input.value, "");
  box.querySelector(".ks-status").textContent = "closed";
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(element.textContent, "Workspace closed.");
  window.close();
});
