// Drive the kit screen in headless Chrome and save a frame every 500 ms through a pass and a flipped-pin fail.
// Run: node test/ui-frames.mjs [base url, default http://localhost:3102/] [out dir, default out/frames] [width] [height]
// Saves idle.png, pass-NN.png, fail-NN.png and the settled pass.png / fail.png; prints click-to-verdict seconds.
// One still instead: node test/ui-frames.mjs <url> <out dir> <width> <height> <name> <wait ms>
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = process.argv[2] ?? "http://localhost:3102/";
const out = process.argv[3] ?? "out/frames";
const width = Number(process.argv[4] ?? 1440);
const height = Number(process.argv[5] ?? 900);
mkdirSync(out, { recursive: true });
const port = 9300 + Math.floor(Math.random() * 500);
const chrome = spawn("google-chrome", ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", `--window-size=${width},${height}`, `--remote-debugging-port=${port}`, `--user-data-dir=${mkdtempSync(join(tmpdir(), "ui-frames-"))}`, "about:blank"], { stdio: "ignore" });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function page() {
  for (let i = 0; i < 50; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const target = targets.find((t) => t.type === "page");
      if (target) return target.webSocketDebuggerUrl;
    } catch {
      // chrome is still starting
    }
    await sleep(200);
  }
  throw new Error("chrome did not start");
}

const ws = new WebSocket(await page());
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
let seq = 0;
const waiting = new Map();
ws.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.id && waiting.has(message.id)) { waiting.get(message.id)(message); waiting.delete(message.id); }
};
const send = (method, params = {}) => new Promise((resolve) => { const id = ++seq; waiting.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
const evaluate = async (expression) => (await send("Runtime.evaluate", { expression, returnByValue: true })).result?.result?.value;
const shot = async (name) => {
  const { result } = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(join(out, `${name}.png`), Buffer.from(result.data, "base64"));
};
const timeline = [];
const badge = `(document.querySelector('.badge')?.textContent ?? '')`;

/** Click, then a frame every 500 ms until the verdict has been on screen for 1.5 s (or 20 s pass). */
async function through(name, click, want) {
  await evaluate(click);
  const t0 = Date.now();
  let verdictAt = null;
  for (let i = 0; i < 40; i++) {
    await shot(`${name}-${String(i).padStart(2, "0")}`);
    timeline.push(`${name} ${((Date.now() - t0) / 1000).toFixed(1)}s lamps=${await evaluate(`[...document.querySelectorAll('.lamp')].map((l) => l.className.replace('lamp lamp-', '')[0]).join('')`)} flip=${await evaluate(`!!document.querySelector('.ctag')`)} badge=${await evaluate(badge)} reversal=${await evaluate(`!!document.querySelector('.move-reverse')`)}`);
    if (verdictAt === null && (await evaluate(badge)) === want) verdictAt = (Date.now() - t0) / 1000;
    if (verdictAt !== null && (Date.now() - t0) / 1000 - verdictAt > 1.5) break;
    await sleep(Math.max(0, (i + 1) * 500 - (Date.now() - t0)));
  }
  await shot(name);
  return verdictAt;
}

const still = process.argv[6];
try {
  if (still) {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: base });
    await sleep(Number(process.argv[7] ?? 4000));
    await shot(still);
    console.log(JSON.stringify({ still, badge: await evaluate(badge), emulated: /emulat/i.test(await evaluate(`document.body.innerText`)) }));
    process.exit(0);
  }
  await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: base });
  const t0 = Date.now();
  while (Date.now() - t0 < 20000 && !(await evaluate(`!!document.querySelector('.circuit-svg') && document.querySelectorAll('.fact').length > 0`))) await sleep(100);
  // the balance comes from CREEM and the page history from Keenable: wait for both, at most 12 s
  while (Date.now() - t0 < 12000 && !(await evaluate(`/\d/.test(document.querySelector('.chip-balance b')?.textContent ?? '') && !!document.querySelector('.source-history')`))) await sleep(100);
  await sleep(800);
  await shot("idle");
  const pass = await through("pass", `document.querySelector('.run-btn').click()`, "PROVEN");
  const fail = await through("fail", `document.querySelector('.break-btn').click()`, "NOT PROVEN");
  const text = await evaluate(`document.body.innerText`);
  console.log(timeline.join("\n"));
  console.log(JSON.stringify({ base, width, height, pass_s: pass, fail_s: fail, emulated: /emulat/i.test(text), key_chip: /API key/i.test(text), overflow: await evaluate(`document.documentElement.scrollHeight > innerHeight || document.documentElement.scrollWidth > innerWidth`) }));
} finally {
  ws.close();
  chrome.kill();
}
process.on("exit", () => chrome.kill());
