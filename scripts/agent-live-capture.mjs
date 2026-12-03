// Capture the Agent drawer at 1920 × 1080. Default replays the checked-in events offline.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const size = { width: 1920, height: 1080 };
const beatNames = ["00-research", "01-no-order-key", "02-payment-required", "03-funded", "04-nack-reversed", "05-order-key-issued", "06-mock-accepted", "07-changed-refused"];
const out = resolve(process.env.AGENTLIVE_SHOTS ?? "out/shots-agentlive");
const live = process.argv[2] === "--live";
const scratch = await mkdtemp(join(tmpdir(), "firstack-agent-capture-"));
let server, browser, context, video;
let success = false;

try {
  assert.ok(live ? process.argv.length === 4 : process.argv.length === 2, "Usage: node scripts/agent-live-capture.mjs [--live http://127.0.0.1:32xx]");
  await mkdir(out, { recursive: true });
  for (const name of [...beatNames.map(stem => `${stem}.png`), "agent-live.webm"]) {
    const exists = await access(join(out, name)).then(() => true, () => false);
    assert.ok(!exists, "Capture targets exist. Set AGENTLIVE_SHOTS to a new directory.");
  }
  let base;
  if (live) {
    base = new URL(process.argv[3]);
    assert.ok(base.protocol === "http:" && base.hostname === "127.0.0.1" && /^32\d\d$/.test(base.port)
      && base.pathname === "/" && !base.search && !base.hash && !base.username && !base.password, "Use a local 32xx rehearsal server");
    assert.ok(process.env.KIT_DEMO_API_KEY, "Set the rehearsal customer key in the environment");
  } else {
    const root = fileURLToPath(new URL("../public/workstation/", import.meta.url));
    const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json" };
    server = createServer(async (req, res) => {
      const path = new URL(req.url, "http://127.0.0.1").pathname;
      if (req.method !== "GET" || !path.startsWith("/workstation")) { res.writeHead(404).end(); return; }
      const name = path === "/workstation" ? "index.html" : path.slice("/workstation/".length);
      const file = resolve(root, name), contentType = types[extname(file)];
      if (!file.startsWith(`${resolve(root)}${sep}`) || !contentType || !(await stat(file).catch(() => null))?.isFile()) {
        res.writeHead(404).end(); return;
      }
      res.writeHead(200, { "content-type": contentType });
      const body = createReadStream(file);
      body.on("error", () => res.destroy());
      body.pipe(res);
    });
    await new Promise((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
    base = new URL(`http://127.0.0.1:${server.address().port}`);
  }
  const { chromium } = createRequire(new URL("./record/package.json", import.meta.url))("playwright-core");
  browser = await chromium.launch({
    executablePath: process.env.AGENTLIVE_CHROMIUM || undefined,
    args: ["--enable-unsafe-swiftshader", "--use-gl=angle", "--use-angle=swiftshader", "--renderer-process-limit=2"],
  });
  context = await browser.newContext({ viewport: size, recordVideo: { dir: scratch, size }, deviceScaleFactor: 1 });
  const requests = [], faults = [];
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/")) requests.push(url.pathname);
    if (url.origin !== base.origin || (!live && url.pathname.startsWith("/api/"))) return route.abort();
    return route.continue();
  });
  const page = await context.newPage();
  page.on("pageerror", error => faults.push(error.name));
  video = page.video();
  await page.goto(new URL(`/workstation?agent=${live ? "live" : "recorded&steps=1"}`, base).href);
  const panel = page.locator("#agent-live"), evidence = page.locator("#agent-live-evidence");
  await panel.waitFor({ timeout: 15_000 });
  if (live) {
    const toolbarSettings = page.locator('#toolbar button[data-panel="settings"]');
    const settings = await toolbarSettings.count() ? toolbarSettings : page.locator('details:has(#apikey) > summary');
    await settings.click();
    const field = page.locator("#apikey");
    await field.fill(process.env.KIT_DEMO_API_KEY);
    await field.press("Tab");
    await settings.click();
    await panel.getByText(/^Connected/).waitFor({ timeout: 15_000 });
    console.log("Workstation observing; launch the driver now.");
  }
  const row = (route, status, verdict) => panel.locator(`[data-route="${route}"][data-status="${status}"]${verdict ? `[data-verdict="${verdict}"]` : ""}`).last();
  const step = panel.getByRole("button", { name: "Next beat" });
  const snap = async (index, locator, verify = async () => {}) => {
    if (!live) {
      for (let i = 0; i < 32 && !await locator.isVisible(); i++) {
        await step.click({ timeout: 5000 });
        await pause(500);
      }
    }
    await locator.waitFor({ timeout: live ? 230_000 : 5000 });
    await verify();
    await page.screenshot({ path: join(out, `${beatNames[index]}.png`) });
    console.log(`Captured ${beatNames[index]}`);
  };
  await snap(0, row("GET /api/v1/parts/{mpn}/research", 200));
  await snap(1, panel.locator('[data-route="POST /api/v1/order"][data-status="428"], [data-route="POST /api/v1/order"][data-status="402"]').last());
  await snap(2, panel.locator('[data-route="POST /api/v1/orderkey"][data-status="402"], [data-route="POST /api/v1/check"][data-status="402"]').last());
  await snap(3, panel.locator(".al-row").filter({ hasText: /test credits|balance.*(?:200|20)\s*credits/i }).last());
  await snap(4, evidence.getByText(/0x48 NACK/i).first(), async () => {
    assert.match(await evidence.textContent(), /Reversed 20 credits/i);
  });
  await snap(5, row("POST /api/v1/orderkey", 200, "contact"), async () => {
    await evidence.getByText(/Order key issued/i).first().waitFor();
    await evidence.getByText(/0x48 ACK/i).first().waitFor();
  });
  await snap(6, row("POST /api/v1/order", 200));
  await snap(7, row("POST /api/v1/order", 409));
  if (!live) {
    assert.deepEqual(requests, [], "Recorded playback must not contact FirstAck APIs");
    assert.equal(await panel.getAttribute("data-source"), "recorded");
  }
  assert.deepEqual(faults, [], "Workstation page errors");
  await pause(1600);
  success = true;
} finally {
  try {
    await context?.close();
    if (success) await video?.saveAs(join(out, "agent-live.webm"));
  } finally {
    await browser?.close();
    if (server) await new Promise(ok => server.close(ok));
    await rm(scratch, { recursive: true, force: true });
  }
}
