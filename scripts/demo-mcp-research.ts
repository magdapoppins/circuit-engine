// Local-only, scripted stdio client against the real Next.js routes; no LLM or payment provider calls.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CheckResult } from "../src/lib/check/check";
import { runKit } from "../src/lib/kit/kit";
import type { ResearchResult } from "../src/lib/library/research";
import { fakeCreem } from "../test/fake-creem";

const fixture = "test/fixtures/orderkey";
const url = "http://127.0.0.1:3267";
const work = mkdtempSync(join(tmpdir(), "firstack-research-"));
const requirePio = process.argv.includes("--require-pio");
const creem = fakeCreem();
const billing = createServer(async (req, res) => {
  try {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const response = await creem.fetchMock(`${url}${req.url}`, { method: req.method, body: chunks.length ? Buffer.concat(chunks).toString() : undefined });
    res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
  } catch {
    res.writeHead(500).end();
  }
});

let app: ChildProcess | undefined;
let stopped: Promise<unknown> | undefined;
let db: { close(): void } | undefined;
const signalApp = (signal: NodeJS.Signals) => {
  if (!app?.pid) return;
  try { process.kill(-app.pid, signal); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
};
const stop = () => signalApp("SIGTERM");
const mcp = new Client({ name: "research-rehearsal", version: "1" });

try {
  cpSync(join(fixture, "kit"), join(work, "kit"), { recursive: true });
  await new Promise<void>((ok, fail) => billing.once("error", fail).listen(0, "127.0.0.1", ok));
  Object.assign(process.env, {
    APP_BASE_URL: url, DATABASE_PATH: join(work, "demo.db"), KIT_OUT_ROOT: work, LIBRARY_REPO_ROOT: "",
    CREEM_API_BASE: `http://127.0.0.1:${(billing.address() as AddressInfo).port}/v1`, CREEM_API_KEY: "local-stand-in",
    KEENABLE_API_KEY: "", KEENABLE_MONITOR_SECRET: "", DRIVER_LLM_CMD: "", ANTHROPIC_API_KEY: "", VERDA_API_KEY: "",
    CHECK_UNSANDBOXED: "0", CHECK_PIO: requirePio ? "1" : "0", NEXT_TELEMETRY_DISABLED: "1",
    RAYON_NUM_THREADS: "2", UV_THREADPOOL_SIZE: "2", PLATFORMIO_RUN_JOBS: "2", PLATFORMIO_SETTING_ENABLE_TELEMETRY: "no",
  });
  const warm = await runKit("TMP1075", { outRoot: join(work, "kit") });
  assert(warm.proven, warm.evidence.verdict);
  console.log(`Stored kit prewarmed from the checked-in TMP1075 reading/driver: ${warm.gate.examples.passed}/${warm.gate.examples.total} examples. No new generation.`);

  app = spawn("pnpm", ["dev", "--hostname", "127.0.0.1", "--port", "3267"], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  stopped = once(app, "close");
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await new Promise<void>((ok, fail) => {
    let output = "";
    const timer = setTimeout(() => fail(new Error(`Next.js not ready\n${output}`)), 30_000);
    const take = (chunk: Buffer) => {
      output = (output + String(chunk)).slice(-8_000);
      if (/Ready in/.test(output)) { clearTimeout(timer); ok(); }
    };
    app!.stdout!.on("data", take);
    app!.stderr!.on("data", take);
    app!.once("error", (error) => { clearTimeout(timer); fail(error); });
    app!.once("close", (code) => { clearTimeout(timer); fail(new Error(`Next.js exited ${code}\n${output}`)); });
  });
  console.log(`Ready: ${url} (loopback only; mocked CREEM, real API and stdio transport).`);
  const response = await fetch(`${url}/api/v1/customers`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "research@example.invalid" }),
    redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  assert.equal(response.status, 201);
  const { customer_id, api_key } = await response.json() as { customer_id: string; api_key: string };
  const transport = new StdioClientTransport({
    command: "pnpm", args: ["exec", "tsx", "src/mcp/server.ts"],
    env: { PARTS_DESK_URL: url, PARTS_DESK_API_KEY: api_key }, stderr: "inherit",
  });
  await mcp.connect(transport);
  const call = async (name: string, args: Record<string, unknown>, error = false) => {
    const answer = await mcp.callTool({ name, arguments: args }, undefined, { timeout: 280_000 });
    assert.equal(answer.isError === true, error, `${name}: unexpected result; ${JSON.stringify(answer.content).split("\n")[0].slice(0, 300)}`);
    assert(answer.structuredContent);
    return answer.structuredContent as Record<string, unknown>;
  };
  const part = { mpn: "TMP1075" };
  const movements = () => creem.count("/debit") + creem.count("/reverse") + creem.count("/credit");
  const opening = movements();
  console.log('\n> research the TMP1075 for my ESP32 board\n  firstack_research({mpn:"TMP1075",mcu:"esp32"})');
  const research = await call("firstack_research", { ...part, mcu: "esp32" }) as unknown as ResearchResult;
  assert.equal(research.verdict, "proven");
  assert(!research.files.released);
  assert.equal(movements(), opening);
  const prompt = await fetch(`${url}/api/v1/parts/TMP1075/prompt?target=claude-code`, { signal: AbortSignal.timeout(30_000) });
  assert.equal(prompt.status, 200);
  assert.equal((await prompt.json()).prompt, research.next_prompt);
  console.log(research.summary);
  console.log(`Driver model: ${research.provenance.driver_generator?.model ?? "not recorded for this fixture"}.`);
  console.log(research.next_prompt);
  console.log("Stored-only read; zero credit movements. REST and MCP prompts match.");

  console.log('\n> give me the atopile package\n  firstack_atopile_package({mpn:"TMP1075"})');
  const denied = await call("firstack_atopile_package", part, true);
  assert.equal(denied.http_status, 403);
  assert.equal(movements(), opening);
  console.log("403: a kept kit debit is required. No debit for research or for package lookup.");
  const { grant } = await import("../src/lib/ledger");
  db = (await import("../src/lib/db")).getDb();
  await grant(customer_id, 200, "research-rehearsal-only");
  console.log("Local stand-in: add 200 test credits; no money moves. Authorize the cached kit run.");
  const kit = await call("firstack_kit", part);
  assert.equal(kit.proven, true);
  const afterKit = movements();
  const pack = await call("firstack_atopile_package", part);
  const files = pack.files as Record<string, string>;
  assert(files["packages/ti-tmp1075/tmp1075.ato"]?.includes("module tmp1075_driver"));
  assert.equal(movements(), afterKit);
  assert.equal((await call("firstack_balance", {})).balance, 100);
  console.log(`Kept kit debit: 100 credits. Package: ${Object.keys(files).join(", ")}. Export made no additional charge.`);

  console.log('\n> check my netlist before fab\n  firstack_check({netlist_path:"examples/ci/board.net",firmware_dir:"examples/ci/fw/tmp1075node",parts:{U3:"TMP1075"}})');
  const checked = await call("firstack_check", {
    netlist_path: "examples/ci/board.net", firmware_dir: "examples/ci/fw/tmp1075node", parts: { U3: "TMP1075" },
  }) as unknown as Pick<CheckResult, "verdict" | "summary" | "examples" | "firmware" | "board"> & { ledger: { credits: number; reversed: boolean } };
  assert.equal(checked.verdict, "contact", checked.summary);
  assert.equal(checked.examples.decoded, checked.examples.total);
  assert(checked.examples.total > 0);
  assert(checked.firmware.host === "run");
  if (requirePio) assert.equal(checked.firmware.target_build.ok, true, checked.firmware.target_build.detail);
  assert.equal(checked.ledger.credits, 20);
  assert.equal(checked.ledger.reversed, false);
  assert.equal((await call("firstack_balance", {})).balance, 80);
  console.log(`contact at ${checked.board.parts[0].address}: ${checked.examples.decoded}/${checked.examples.total} datasheet examples; firmware and wiring agree with the datasheet in simulation.`);
  console.log(checked.firmware.target_build.ok === true
    ? "Simulated bus, driver compiled for ESP32 (PlatformIO); the same source runs natively against a sensor model built from the same datasheet reading."
    : `Simulated bus and native sensor model; ${checked.firmware.target_build.detail}.`);
  console.log("Kept check debit: 20 credits. Balance: 80. No order placed; nothing ran on a physical board.");
} finally {
  stop();
  const kill = setTimeout(() => signalApp("SIGKILL"), 5_000);
  try { await Promise.all([stopped, mcp.close()]); }
  finally {
    clearTimeout(kill);
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    billing.close();
    db?.close();
    rmSync(work, { recursive: true, force: true });
  }
}
