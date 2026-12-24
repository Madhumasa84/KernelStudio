// Run against a fresh e2e-workspace.sh fixture on an isolated localhost server.
// Requires e2e/pendulum.py and the workflow's loss.png in the notebook root.
import { chromium } from "playwright-core";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const {JUPYTER_URL:url, JUPYTER_TOKEN:token, OUT:dir} = process.env;
assert.equal(new URL(url).hostname, "127.0.0.1");
mkdirSync(dir,{recursive:true});
const results = {checks:[], errors:[]};
function pass(name) {
  results.checks.push(name);
  console.log(name);
}
const api = async (path, method="GET", data) => {
  const r = await fetch(url+"/api/"+path, {method,headers:{Authorization:"token "+token},
    body:data ? JSON.stringify(data) : undefined});
  assert(r.ok);
  return r.json();
};
const nb = (await api("contents/demo.ipynb")).content;
assert.equal(nb.cells[0].id,"launch");
const probe = JSON.parse(readFileSync(new URL("../notebooks/feasibility_jupyter.ipynb",import.meta.url)))
  .cells.find(c=>c.source.join("").includes("class Probe("));
nb.cells[1].source=probe.source;
for (const [id,source] of Object.entries({
  times:"print('SAMPLES', probe.samples)",
  busy:"import time; print('BUSY',flush=True); time.sleep(6); print('FREE')",
  state:"import json; print('STATE', 'hf_fake_token_for_tests' in json.dumps(studio.widget.get_state()))"
})) nb.cells.push({...nb.cells[1],id,source:[source]});
await api("contents/demo.ipynb","PUT",{type:"notebook",format:"json",content:nb});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM||"/snap/bin/chromium",headless:true});
const page=await browser.newPage({viewport:{width:1500,height:1100},permissions:["clipboard-read","clipboard-write"]});
page.on("pageerror",e=>results.errors.push(e.name));
page.on("console",msg=>{if(msg.type()==="error")results.errors.push(msg.text().split("\n")[0].replace(/https?:\S+/g,"[url]"))});
const root=page.locator(".ks-root").first(), tree=root.locator(".ks-tree");
const press=k=>page.keyboard.press(k);
const input=root.locator(".xterm-helper-textarea").first();
const rows=root.locator(".xterm-rows").first();
async function wait(re,timeout=30000) {
  await page.waitForFunction(pattern=>new RegExp(pattern).test(document.querySelector(".ks-term-pane .xterm-rows")?.textContent),re.source,{timeout});
}
async function send(command,pattern) {
  await input.focus();
  await page.keyboard.insertText(command);
  await press("Enter");
  if(pattern) await wait(pattern);
}
const shot=name=>root.screenshot({path:dir+"/"+name+".png"});
const cell=i=>page.locator(".jp-Notebook .jp-Cell").nth(i);
async function run(i) {
  await cell(i).locator(".jp-InputArea .cm-content").first().click();
  await press("Control+Enter");
}
const idle=()=>page.waitForFunction(()=>/\|\s*Idle/.test(document.querySelector("#jp-main-statusbar")?.textContent??""),null,{timeout:90000});
const open=name=>tree.getByText(name,{exact:true}).first().click();
try{
  await page.goto(url+"/lab/tree/demo.ipynb?token="+token);
  await idle();
  await run(0);
  await root.locator(".conn-connected").waitFor({timeout:60000});
  await run(1);
  await cell(1).locator(".jp-OutputArea").getByText("100/100 round trips",{exact:true}).waitFor({timeout:90000});
  await page.waitForTimeout(500);
  await run(2);
  const output=cell(2).locator(".jp-OutputArea-output").filter({hasText:"SAMPLES"});
  await output.waitFor();
  results.probe_ms=JSON.parse((await output.innerText()).split("SAMPLES")[1].trim());
  assert.equal(results.probe_ms.length,100);
  pass("100 binary widget round trips via Rust ping");
  await root.getByRole("button",{name:"New terminal"}).first().click();
  await input.waitFor();
  await wait(/demo/);
  await send("pwd; ls -la; whoami; uname -a; python --version; git --version; tty",/\/dev\/pts\/\d/);
  assert.match(await rows.textContent(),/Linux.*Python 3.*git version/);
  await send("mkdir -p kernelstudio-test; cd kernelstudio-test");
  await send("export KS_TEST=123");
  await send("echo $KS_TEST; pwd; test -t 0 && test -t 1 && echo REAL-$((3*7))",/123.*kernelstudio-test.*REAL-21/);
  pass("Bash, six commands, real PTY, persistent cwd and environment");
  await send("printf '\\033[32m%s\\033[0m\\n' 'Δλ-東京'; echo color-$((5*5))",/color-25/);
  assert.match(await rows.textContent(),/Δλ-東京/);
  await send("read -p 'Name? ' n; echo RESPONSE-$n",/Name\? /);
  await send("input42",/RESPONSE-input42/);
  await send("for i in 1 2; do");
  await send("echo MULTI-$i; done",/MULTI-1.*MULTI-2/);
  await press("ArrowUp"); await press("Enter");
  await wait(/MULTI-2.*MULTI-2/);
  await send("touch kscomplete42");
  await page.keyboard.type("echo kscomp"); await press("Tab"); await press("Enter");
  await wait(/kscomplete42.*kscomplete42.*kscomplete42/);
  pass("ANSI, UTF-8, prompt, multiline loop, history and completion");
  await send("python -q",/>>>/); await send("print(676*3)",/2028/); await press("Control+d");
  await send("sleep 45"); await page.waitForTimeout(500); await press("Control+c");
  await send("echo stopped-$((6*6))",/stopped-36/);
  await send("vim -Nu NONE scratch.txt",/scratch.txt.*New/);
  await page.keyboard.type("iEdited-in-vim"); await press("Escape");
  await page.keyboard.type(":wq"); await press("Enter");
  await wait(/scratch.txt.*demo:kernelstudio-test/);
  await send("wc -c < scratch.txt; echo vim-$((6*9))",/14.*vim-54/);
  pass("Python REPL, Ctrl+D, interrupt long job, Vim save");
  await page.evaluate(()=>navigator.clipboard.writeText("echo paste-$((7*7))"));
  await input.focus(); await press("Control+Shift+v"); await wait(/echo paste-/); await press("Enter"); await wait(/paste-49/);
  await send("echo done-$((8*8))",/done-64/);
  assert.equal((await rows.textContent()).split("echo paste-").length-1,1,"paste must insert the command once");
  await send("printf '\\033]52;c;c3ludGhldGlj\\007'; echo OSC-$((2*88))",/OSC-176/);
  assert.equal(await page.evaluate(()=>navigator.clipboard.readText()),"echo paste-$((7*7))");
  pass("Clipboard paste and ignored OSC 52 write");
  await send("cd ..; stty size; echo SIZE-$((2*3))",/SIZE-6/);
  await root.locator(".ks-term-list-actions button").first().click();
  await root.locator(".ks-term-item").nth(1).waitFor();
  await root.getByRole("button",{name:/Split: show/}).click();
  await root.locator(".ks-term-pane").nth(1).waitFor();
  await shot("split");
  await root.getByRole("button",{name:"Unsplit"}).click();
  await root.locator(".ks-term-item").first().click();
  await page.setViewportSize({width:1320,height:980});
  await page.waitForTimeout(600);
  await send("stty size; echo WIDTH-$((4*8))",/WIDTH-32/);
  pass("Two terminals, split and resize");
  await root.locator('button[aria-label="Settings"]').click();
  await root.getByLabel("Autosave", {exact:true}).check();
  await root.locator('button[aria-label="Explorer"]').click();
  await open("pendulum.py");
  const editor=root.locator(".ks-cm-host .cm-content");
  await editor.waitFor();
  await editor.click(); await press("Control+End"); await page.keyboard.type("# autosave");
  await root.locator(".ks-tab.dirty").waitFor();
  await root.locator(".ks-tab.dirty").waitFor({state:"detached"});
  await send("grep -q autosave pendulum.py && echo SAVED-$((2*16))",/SAVED-32/);
  pass("Autosave verified from shell");
  await send("python pendulum.py > robot.json && echo SIM-$((2*99))");
  await editor.click(); await press("Control+End");
  await page.keyboard.type("# suffix");
  await root.locator(".ks-tab.dirty").waitFor();
  await press("Control+z"); await press("Control+Shift+z");
  await root.locator(".ks-tab.dirty").waitFor();
  await press("Control+z");
  await wait(/SIM-198/,90000);
  pass("MuJoCo from terminal and CodeMirror dirty/undo/redo");
  await open("pendulum.png"); await root.locator("img[alt='pendulum.png']").waitFor();
  await shot("frame");
  await open("pendulum.webm");
  await root.locator("video").evaluate(v=>v.play());
  await page.waitForFunction(()=>document.querySelector(".ks-root video")?.currentTime>.3);
  await shot("video");
  await open("loss.png"); await root.locator("img[alt='loss.png']").waitFor();
  await shot("loss");
  assert.equal(results.errors.filter(e=>e.includes("ERR_FILE_NOT_FOUND")).length,0);
  pass("Simulation image, WebM playback, ML plot and editor tabs");
  await run(3);
  await cell(3).locator(".jp-OutputArea-output").filter({hasText:"BUSY"}).waitFor();
  const t=Date.now();
  await send("echo QUEUED-$((4*11))",/QUEUED-44/);
  results.busy_ms=Date.now()-t;
  await run(4);
  await cell(4).locator(".jp-OutputArea-output").filter({hasText:"STATE False"}).waitFor();
  assert(!await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]).includes("hf_fake_token_for_tests")));
  pass("Busy cell input delivery and synthetic token absent from widget and web storage");
  await page.reload(); await idle(); await run(0); await root.locator(".ks-term-item").first().click(); await wait(/QUEUED-44/);
  pass("Refresh and relaunch recover scrollback");
  // Restart through Lab so it can invalidate the old widget subshell.
  await page.locator(".lm-MenuBar-itemLabel").filter({hasText:/^Kernel$/}).click();
  await page.locator(".lm-Menu-itemLabel").filter({hasText:/^Restart Kernel(…|\.\.\.)?$/}).first().click();
  const [restart]=await Promise.all([
    page.waitForResponse(r=>new URL(r.url()).pathname.endsWith("/restart") && r.request().method()==="POST"),
    page.locator(".jp-Dialog .jp-mod-accept").click({timeout:10000})
  ]);
  assert(restart.ok());
  await idle(); await run(0);
  await root.locator(".conn-connected").waitFor();
  assert.equal(await root.locator(".ks-term-item").count(),0);
  pass("Restart gives a new session without prior terminals");
} catch(e) {
  results.failure=String(e).split("\n")[0].slice(0,170);
  console.error(results.failure,e.stack.split("\n").filter(l=>l.includes("interactive.mjs")).slice(-2));
  await shot("diagnostic").catch(()=>{});
  process.exitCode=1;
} finally {
  writeFileSync(dir+"/interactive.json",JSON.stringify(results,null,2));
  await browser.close();
}
