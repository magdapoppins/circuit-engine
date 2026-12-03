// Live headless Chrome rehearsal: three kit runs per viewport, six per invocation.
// node scripts/demo-shots.mjs [base URL, default http://localhost:3100/] [output root, default out/shots]
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const base = new URL(process.argv[2] ?? "http://localhost:3100/");
const out = process.argv[3] ?? "out/shots";
const profile = mkdtempSync(join(tmpdir(), "demo-shots-"));
const chrome = spawn(process.env.CHROME_BIN || "google-chrome", [
  "--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
  "--remote-debugging-port=0", `--user-data-dir=${profile}`, "about:blank",
], { stdio: "ignore" });
let launchError;
chrome.on("error", (error) => { launchError = error; });
const exited = new Promise((resolve) => chrome.once("close", resolve));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (check, timeout, description) => {
  const deadline = performance.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await sleep(30);
  } while (performance.now() < deadline);
  throw new Error(`Timed out after ${timeout / 1000}s waiting for ${description}`);
};

let ws;
let seq = 0;
let frame = "startup";
let runs = 0;
const pending = new Map();
const requests = new Map();
const diagnostics = [];
// Never log request headers, payloads, query strings, or arbitrary console objects.
const clean = (text) => String(text).replace(/https?:\/\/[^\s"'<>]+/g, (url) => route(url))
  .replace(/\b(?:pd|sk|creem|key|token)[_-][\w.-]+/gi, "[redacted]")
  .replace(/\b(Bearer\s+|(?:api[-_ ]?key|token|secret|authorization)[=:]\s*)[^\s,;]+/gi, "$1[redacted]")
  .slice(0, 500);
function route(value) {
  try { return new URL(value).pathname; } catch { return "[unknown URL]"; }
}
function report(kind, text) {
  const line = `${frame} ${kind}: ${clean(text)}`;
  diagnostics.push(line);
  console.error(line);
}
function receive({ data }) {
  const { id, method, params: p, result, error } = JSON.parse(data);
  if (id) {
    const finish = pending.get(id);
    if (finish) finish(result, error);
    return;
  }
  if (method === "Runtime.consoleAPICalled" && p.type === "error") {
    report("console error", p.args.map((arg) => arg.type === "string" ? arg.value : arg.className ?? arg.type).join(" "));
  } else if (method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails;
    const location = d.stackTrace?.callFrames[0] ?? d;
    report("page exception", `${d.exception?.description?.split("\n")[0] ?? d.text} (${route(location.url)}:${location.lineNumber + 1}:${location.columnNumber + 1})`);
  } else if (method === "Log.entryAdded" && p.entry.level === "error") {
    report("browser error", p.entry.text);
  } else if (method === "Network.requestWillBeSent") {
    requests.set(p.requestId, `${p.request.method} ${route(p.request.url)}`);
    if (p.request.method === "POST" && route(p.request.url) === "/api/v1/kit") runs++;
  } else if (method === "Network.responseReceived" && p.response.status >= 400) {
    report("HTTP failure", `${requests.get(p.requestId) ?? route(p.response.url)} → ${p.response.status}`);
  } else if (method === "Network.loadingFailed") {
    report("request failed", `${requests.get(p.requestId) ?? p.type} → ${p.errorText}`);
    requests.delete(p.requestId);
  } else if (method === "Network.loadingFinished") {
    requests.delete(p.requestId);
  }
}
function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Chrome did not answer ${method}`));
    }, 5000);
    pending.set(id, (result, error) => {
      clearTimeout(timer);
      pending.delete(id);
      if (error) reject(new Error(`Chrome ${method}: ${clean(error.message)}`));
      else resolve(result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function evaluate(expression) {
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, returnByValue: true });
  if (exceptionDetails) throw new Error(clean(exceptionDetails.exception?.description ?? exceptionDetails.text));
  return result.value;
}
const text = (selector) => `document.querySelector(${JSON.stringify(selector)})?.textContent.trim()`;
const exists = (selector) => `!!document.querySelector(${JSON.stringify(selector)})`;
const wait = (expression, description) => until(() => evaluate(expression), 20000, description);
const seconds = (start) => Number(((performance.now() - start) / 1000).toFixed(2));
async function key(key, code, windowsVirtualKeyCode) {
  const params = { key, code, windowsVirtualKeyCode };
  await send("Input.dispatchKeyEvent", { ...params, type: "rawKeyDown" });
  await send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}
async function shot(dir, name, guard = "true") {
  if (!await evaluate(guard)) throw new Error(`Missed the ${name} state before capture`);
  const { data } = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  if (!await evaluate(guard)) throw new Error(`Left the ${name} state during capture`);
  writeFileSync(join(dir, `${name}.png`), Buffer.from(data, "base64"));
}
async function verdict(expected, start) {
  return until(async () => {
    const state = await evaluate(`({ badge: ${text(".result .badge")}, error: ${text(".result-why")}, payment: ${exists(".topup")} })`);
    if (state.payment) throw new Error(`HTTP 402: demo balance cannot fund ${frame}`);
    if (state.badge && (state.badge !== expected || state.error?.startsWith("Could not run:"))) {
      throw new Error(`${frame}: ${state.badge} at ${seconds(start)}s${state.error ? ` — ${clean(state.error)}` : ""}`);
    }
    return state.badge === expected ? { elapsed: seconds(start) } : null;
  }, 25000, `${frame}: ${expected}`);
}
const balance = () => evaluate(text(".chip-balance b"));
const passCards = `${exists(".move-debit .amount")} && ${exists(".move-kept")}`;
const failCards = `${exists(".move-debit .amount")} && ${exists(".move-reverse .amount")}`;
const pendingFlip = `${exists(".break-btn.on")} && (${text(".break-btn.on .break-label")} ?? "").includes("Flip address pin") && !${exists(".result .badge")}`;
const storedKit = `${exists(".circuit-svg")} && ${exists(".fact")}`;

try {
  const target = await until(async () => {
    if (launchError) throw launchError;
    if (chrome.exitCode !== null) throw new Error(`Chrome exited with status ${chrome.exitCode}`);
    try {
      const port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1000) })).json();
      return pages.find((page) => page.type === "page")?.webSocketDebuggerUrl;
    } catch { return null; }
  }, 10000, "Chrome's debugger");
  ws = new WebSocket(target);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Chrome debugger connection timed out")), 5000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("Chrome debugger connection failed")); };
  });
  ws.onmessage = receive;
  await Promise.all(["Page", "Runtime", "Network", "Log"].map((domain) => send(`${domain}.enable`)));

  for (const [width, height] of [[1440, 900], [1920, 1080]]) {
    const dir = join(out, String(width));
    mkdirSync(dir, { recursive: true });
    frame = `${width}/idle`;
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
    const nav = await send("Page.navigate", { url: base.href });
    if (nav.errorText) throw new Error(`Navigation failed: ${clean(nav.errorText)}`);
    await wait(`document.readyState === "complete" && ${storedKit} && ${exists(".pick.on")} && !${exists(".result .badge")}`, "the stored kit on the idle screen");
    await sleep(800); // Let initial fonts, source metadata, and entrance animations settle.
    await shot(dir, "idle");
    const before = await balance();

    frame = `${width}/pass`;
    let start = performance.now();
    await key("Enter", "Enter", 13);
    const pass = await verdict("PROVEN", start);
    await wait(passCards, "the debit and kept charge cards");
    await sleep(850);
    await shot(dir, "pass", passCards);
    const afterPass = await balance();
    console.log(`${frame}: ${pass.elapsed.toFixed(2)}s from Enter to PROVEN`);

    frame = `${width}/flip`;
    start = performance.now();
    await key("1", "Digit1", 49);
    await wait(pendingFlip, "the active flip before its verdict");
    await shot(dir, "flip", pendingFlip);
    frame = `${width}/fail`;
    const fail = await verdict("NOT PROVEN", start);
    await wait(failCards, "the debit and reversal cards");
    await sleep(850);
    await shot(dir, "fail", failCards);
    const afterFail = await balance();
    console.log(`${frame}: ${fail.elapsed.toFixed(2)}s from 1 to NOT PROVEN`);

    frame = `${width}/part2`;
    if (!await evaluate(`(() => {
      const chip = [...document.querySelectorAll('.pick')][1];
      if (chip?.querySelector('b')?.textContent.trim() !== 'TMP118') return false;
      chip.click();
      document.querySelector('.part input').focus();
      return true;
    })()`)) throw new Error("Second part chip is not TMP118");
    await wait(`${text(".pick.on b")} === "TMP118" && !${exists(".result .badge")}`, "TMP118 selected and the previous verdict cleared");
    start = performance.now();
    await key("Enter", "Enter", 13);
    const part2 = await verdict("PROVEN", start);
    await wait(passCards, "the TMP118 debit and kept charge cards");
    await sleep(850);
    await shot(dir, "part2", passCards);
    console.log(`${frame}: ${part2.elapsed.toFixed(2)}s from Enter to PROVEN`);
    console.log(`${width} balance (credits): ${before} → ${afterPass} → ${afterFail} → ${await balance()}`);
  }
} catch (error) {
  report("rehearsal stopped", error.message);
  process.exitCode = 1;
} finally {
  console.log(`Kit POSTs observed: ${runs}; diagnostic lines: ${diagnostics.length}`);
  ws?.close();
  chrome.kill();
  await exited;
  rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
}
