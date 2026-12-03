// Local-only scripted FirstAck client. Run at the repo root: pnpm exec tsx demos/agentflow/replay.ts
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CheckResult } from "../../src/lib/check/check";
import { fakeCreem } from "../../test/fake-creem";

const source = "demos/agentflow";
const url = "http://127.0.0.1:3203";
const work = mkdtempSync(join(tmpdir(), "firstack-agentflow-"));
const requirePio = process.argv.includes("--require-pio");
const line = (text: string) => console.log(`${new Date().toISOString()} ${text}`);
const fake = fakeCreem({ checkoutBase: "https://checkout.invalid/stand-in" });
const creem = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await fake.fetchMock(`http://127.0.0.1${req.url}`, {
      method: req.method,
      body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
    });
    res.writeHead(response.status, { "content-type": "application/json" });
    res.end(await response.text());
  } catch {
    res.writeHead(500).end();
  }
});

let proc: ReturnType<typeof spawn> | undefined;
let stopped: Promise<unknown> | undefined;
let mcp: Client | undefined;
let db: { close(): void } | undefined;
function signalDev(signal: NodeJS.Signals) {
  if (!proc?.pid) return;
  try { process.kill(-proc.pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}
const stopOnSignal = () => signalDev("SIGTERM");

try {
  // Use fresh scratch files and credentials every time. Never bring a demo or provider key into this run.
  const board = join(work, "board.net");
  const fwDir = join(work, "firmware");
  const sketch = join(fwDir, "firmware.ino");
  cpSync(join(source, "board.net"), board);
  cpSync(join(source, "firmware"), fwDir, { recursive: true });
  cpSync("test/fixtures/orderkey/kit", join(work, "kit"), { recursive: true });
  await new Promise<void>((ok, fail) => creem.once("error", fail).listen(0, "127.0.0.1", ok));
  Object.assign(process.env, {
    APP_BASE_URL: url,
    DATABASE_PATH: join(work, "app.db"), KIT_OUT_ROOT: work,
    CREEM_API_BASE: `http://127.0.0.1:${(creem.address() as AddressInfo).port}/v1`,
    CREEM_API_KEY: "local-stand-in", CREEM_WEBHOOK_SECRET: "unused-local-stand-in",
    KEENABLE_API_KEY: "", KEENABLE_MONITOR_SECRET: "",
    ORDERKEY_SECRET: randomBytes(32).toString("hex"), CHECK_UNSANDBOXED: "0",
    CHECK_PIO: requirePio ? "1" : (process.env.CHECK_PIO ?? "0"),
    NEXT_TELEMETRY_DISABLED: "1", UV_THREADPOOL_SIZE: "2", RAYON_NUM_THREADS: "2",
    PLATFORMIO_SETTING_ENABLE_TELEMETRY: "no", PLATFORMIO_RUN_JOBS: "2",
  });
  const devArgs = ["dev", "-p", "3203", "--hostname", "127.0.0.1"];
  line(`$ pnpm ${devArgs.join(" ")}`);
  proc = spawn("pnpm", devArgs, { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  stopped = new Promise((ok) => proc!.once("close", ok));
  process.once("SIGINT", stopOnSignal);
  process.once("SIGTERM", stopOnSignal);
  await new Promise<void>((ok, fail) => {
    let log = "";
    const timer = setTimeout(() => fail(new Error("Next.js did not become ready")), 30_000);
    const take = (chunk: Buffer) => {
      log = (log + String(chunk)).slice(-8_000);
      if (/Ready in/.test(log)) { clearTimeout(timer); ok(); }
    };
    proc!.stdout!.on("data", take);
    proc!.stderr!.on("data", take);
    proc!.once("error", (error) => { clearTimeout(timer); fail(error); });
    proc!.once("close", (code) => { clearTimeout(timer); fail(new Error(`Next.js exited ${code} before readiness\n${log}`)); });
  });
  line(`Ready at ${url} (loopback only; local CREEM stand-in)`);

  const api = `${url}/api/v1`;
  const post = (path: string, data: unknown, key?: string) => fetch(api + path, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(280_000),
    headers: { "content-type": "application/json", ...(key ? { "x-api-key": key } : {}) }, body: JSON.stringify(data),
  });
  line("$ POST /api/v1/customers {email: agentflow@example.invalid}");
  const created = await post("/customers", { email: "agentflow@example.invalid" });
  assert.equal(created.status, 201);
  const { customer_id, api_key, balance } = await created.json();
  assert.equal(balance, 0);
  assert.equal(typeof api_key, "string");
  Object.assign(process.env, { FIRSTACK_URL: url, FIRSTACK_API_KEY: api_key, PARTS_DESK_URL: url, PARTS_DESK_API_KEY: api_key });
  line(`HTTP ${created.status}; balance ${balance} credits (customer key not shown)`);

  line("$ pnpm --silent firstack check --netlist board.net --firmware firmware --part U3=TMP1075 --json");
  // Run asynchronously: the stand-in payment provider lives on this event loop.
  const cli = await new Promise<{ code: number | string | null; stdout: string }>((ok) => {
    execFile("pnpm", ["--silent", "firstack", "check", "--netlist", board, "--firmware", fwDir, "--part", "U3=TMP1075", "--json"],
      { encoding: "utf8", timeout: 40_000 }, (error, stdout) => ok({ code: error ? error.code ?? null : 0, stdout }));
  });
  assert.equal(cli.code, 3, "Expected the FirstAck CLI to request payment");
  const unpaid = JSON.parse(cli.stdout);
  assert.equal(unpaid.http_status, 402);
  assert.equal(unpaid.balance, 0);
  assert.equal(unpaid.required, 20);
  assert.equal(unpaid.debited, false);
  assert.match(unpaid.checkout_url, /^https:\/\/checkout\.invalid\/stand-in\//);
  line(`HTTP ${unpaid.http_status}; required ${unpaid.required} credits, balance ${unpaid.balance}; nothing debited`);
  line(`Checkout: ${unpaid.checkout_url} (inert)`);

  line("$ ledger.grant(customer, 200)  # stand-in for human payment; no money moves");
  const { grant } = await import("../../src/lib/ledger");
  db = (await import("../../src/lib/db")).getDb();
  await grant(customer_id, 200, "agentflow-stand-in-payment");
  const readBalance = async () => {
    const reply = await fetch(`${api}/balance`, { headers: { "x-api-key": api_key }, signal: AbortSignal.timeout(30_000) });
    assert.equal(reply.status, 200);
    return (await reply.json()).balance;
  };
  assert.equal(await readBalance(), 200);
  line("Balance: 200 credits");

  mcp = new Client({ name: "agentflow-rehearsal", version: "1" });
  const env = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
  await mcp.connect(new StdioClientTransport({ command: "pnpm", args: ["--silent", "mcp"], env, stderr: "inherit" }));
  const args = { netlist_path: board, firmware_dir: fwDir, parts: { U3: "TMP1075" } };
  const call = (name: string, extra = {}) => mcp!.callTool({ name, arguments: { ...args, ...extra } }, undefined, { timeout: 280_000 });
  line('> firstack_check({netlist_path: "board.net", firmware_dir: "firmware", parts: {U3: "TMP1075"}})');
  const failed = (await call("firstack_check")).structuredContent as Pick<CheckResult, "verdict" | "summary" | "firmware"> & { ledger: { credits: number; reversed: boolean } };
  assert.equal(failed?.verdict, "no_contact", failed?.summary ?? "No check result from MCP");
  assert.match(failed.summary, /Firmware calls 0x48.*A0 is on \+3V3, which selects 0x49/);
  assert.equal(failed.firmware.host, "run");
  if (requirePio) assert.equal(failed.firmware.target_build.ok, true, failed.firmware.target_build.detail);
  const nack = failed.firmware.transactions.find((t) => t.address === 0x48 && !t.ack);
  assert.ok(nack);
  assert.equal(failed.ledger.reversed, true);
  assert.equal(await readBalance(), 200);
  line(failed.summary);
  line(`Bus trace (simulated): ${nack.phase} ${nack.direction} 0x${nack.address.toString(16)} NACK ${nack.bytes}`);
  line(`Debit reversed (${failed.ledger.credits} credits returned); balance 200; no Order key`);

  const design = () => ({ netlist: readFileSync(board, "utf8"), firmware_files: [{ path: "firmware.ino", content: readFileSync(sketch, "utf8") }], parts: args.parts });
  line("$ POST /api/v1/order  # unchanged draft, no key");
  const noKey = await post("/order", design(), api_key);
  assert.ok([402, 428].includes(noKey.status));
  const refused = await noKey.json();
  assert.equal(refused.error.code ?? refused.error, "order_key_required");
  assert.equal(refused.order, "refused");
  line(`Order refused: no Order key (${refused.mock})`);

  const original = readFileSync(sketch, "utf8");
  const before = "static const uint8_t TMP1075_ADDR = 0x48;";
  const after = "static const uint8_t TMP1075_ADDR = 0x49;";
  assert.equal(original.split(before).length, 2);
  line("$ edit firmware/firmware.ino  # one line");
  writeFileSync(sketch, original.replace(before, after));
  line(`- ${before}`);
  line(`+ ${after}`);

  line("$ POST /api/v1/orderkey  # same netlist, fixed firmware");
  const issued = await post("/orderkey", design(), api_key);
  assert.equal(issued.status, 200);
  const { check, ledger, order_key } = await issued.json() as { check: CheckResult; ledger: { credits: number; reversed: boolean }; order_key?: { key: string } };
  assert.equal(check.verdict, "contact", check.summary);
  assert.ok(check.examples.total > 0);
  assert.equal(check.examples.decoded, check.examples.total);
  assert.equal(check.firmware.host, "run");
  if (requirePio) assert.equal(check.firmware.target_build.ok, true, check.firmware.target_build.detail);
  assert.ok(order_key && order_key.key.startsWith("fak_"));
  assert.equal(ledger.reversed, false);
  assert.equal(await readBalance(), 180);
  line(check.summary);
  const target = check.firmware.target_build.ok === true ? "driver compiled for ESP32 (PlatformIO)" : `ESP32 build ${check.firmware.target_build.detail}`;
  line(`Simulated bus, ${target}; the same source runs natively against a sensor model built from the same datasheet reading.`);
  line(`Charged ${ledger.credits} credits; balance 180; Order key returned (not shown)`);

  const accepted = await post("/order", { ...design(), key: order_key.key }, api_key);
  assert.equal(accepted.status, 200);
  const order = await accepted.json();
  assert.equal(order.order, "mock-accepted");
  line(`POST /api/v1/order: HTTP ${accepted.status} ${order.order} (${order.mock})`);
  const net = readFileSync(board, "utf8");
  assert.match(net, /\(ref "R1"\) \(value "4k7"\)/);
  line('$ edit board.net: R1 4k7 -> 10k; POST /api/v1/order with the same key');
  writeFileSync(board, net.replace('(ref "R1") (value "4k7")', '(ref "R1") (value "10k")'));
  const changed = await post("/order", { ...design(), key: order_key.key }, api_key);
  assert.equal(changed.status, 409);
  const conflict = await changed.json();
  assert.deepEqual(conflict.changed, ["netlist"]);
  line(`HTTP ${changed.status}: ${conflict.error.message}`);
} finally {
  signalDev("SIGTERM");
  const kill = setTimeout(() => signalDev("SIGKILL"), 5_000);
  try { await Promise.all([stopped, mcp?.close()]); }
  finally {
    clearTimeout(kill);
    process.off("SIGINT", stopOnSignal);
    process.off("SIGTERM", stopOnSignal);
    creem.close();
    db?.close();
    rmSync(work, { recursive: true, force: true });
  }
}
