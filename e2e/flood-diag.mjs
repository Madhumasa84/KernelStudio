// Diagnostic: where does terminal throughput go in a real notebook? Records
// websocket frames (kernel->browser batches, browser->kernel acks) during a flood.
import { chromium } from "playwright-core";
const URL = process.env.JUPYTER_URL ?? "http://127.0.0.1:8899";
const TOKEN = process.env.JUPYTER_TOKEN ?? "";
const MB = Number(process.env.MB ?? 10);
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM ?? "/snap/bin/chromium", headless: true, args: ["--no-sandbox", "--disable-gpu"] });
const page = await (await browser.newContext({ viewport: { width: 1500, height: 1000 } })).newPage();
const frames = [];
let recording = false;
page.on("websocket", (ws) => {
  if (!ws.url().includes("/channels")) return;
  const rec = (dir) => (f) => {
    if (!recording) return;
    const size = typeof f.payload === "string" ? f.payload.length : f.payload.byteLength;
    const text = typeof f.payload === "string" ? f.payload : Buffer.from(f.payload).toString("latin1", 0, Math.min(4000, f.payload.byteLength));
    frames.push({ t: performance.now(), dir, size, comm: /comm_msg/.test(text), ack: /term\.ack/.test(text) });
  };
  ws.on("framereceived", rec("in"));
  ws.on("framesent", rec("out"));
});
await page.goto(`${URL}/lab/tree/demo.ipynb?token=${TOKEN}`);
await page.locator(".jp-Notebook .jp-Cell").first().waitFor({ timeout: 60000 });
await page.waitForTimeout(2500);
await page.locator(".jp-Notebook .jp-Cell .cm-content").first().click();
await page.keyboard.press("Shift+Enter");
await page.locator(".ks-status.conn-connected").waitFor({ timeout: 60000 });
await page.locator(".ks-root").getByRole("button", { name: "New terminal" }).first().click();
await page.locator(".ks-term-pane .xterm-helper-textarea").first().waitFor();
await page.waitForTimeout(1500);
const termText = () => page.evaluate(() => [...document.querySelectorAll(".ks-term-pane .xterm-rows")].map((e) => e.textContent).join("\n"));
await page.locator(".ks-term-pane .xterm-helper-textarea").first().focus();
recording = true;
const t0 = performance.now();
await page.keyboard.type(`head -c ${MB * 1000000} /dev/zero | tr '\\0' x | fold -w 200; echo END-$((40+2))\n`, { delay: 1 });
while (!/END-42/.test(await termText())) await page.waitForTimeout(20);
const dt = performance.now() - t0;
recording = false;
const ins = frames.filter((f) => f.dir === "in" && f.comm), outs = frames.filter((f) => f.dir === "out" && f.comm);
const inBytes = ins.reduce((s, f) => s + f.size, 0);
// Gaps: browser-side = in -> next out; kernel-side = out -> next in.
let bGaps = [], kGaps = [];
for (const f of outs) { const prevIn = ins.filter((i) => i.t <= f.t).at(-1); if (prevIn) bGaps.push(f.t - prevIn.t); const nextIn = ins.find((i) => i.t > f.t); if (nextIn) kGaps.push(nextIn.t - f.t); }
const q = (a, p) => { const s = [...a].sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(p * (s.length - 1))]) : null; };
const inGaps = ins.slice(1).map((f, i) => f.t - ins[i].t);
console.log(JSON.stringify({
  payload_mb: MB, seconds: +(dt / 1000).toFixed(2), wire_mb_per_s: +(inBytes / dt / 1000).toFixed(2),
  in_msgs: ins.length, out_msgs: outs.length, avg_in_kb: +(inBytes / ins.length / 1024).toFixed(1),
  in_interval_ms: { p50: q(inGaps, 0.5), p90: q(inGaps, 0.9), max: q(inGaps, 1) },
  browser_in_to_out_ms: { p50: q(bGaps, 0.5), p90: q(bGaps, 0.9) },
  kernel_out_to_in_ms: { p50: q(kGaps, 0.5), p90: q(kGaps, 0.9), max: q(kGaps, 1) },
}, null, 1));
await browser.close();
