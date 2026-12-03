// Scripted MCP client: offline rehearsal by default, or an explicit CREEM test-mode demo.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { playbackApi, PLAYBACK_CHECKOUT, PLAYBACK_KEY, PLAYBACK_MPN } from "../src/mcp/playback";

const flags = process.argv.slice(2);
if (flags[0] === "--scripted") {
  const { agentLiveMain } = await import("./agent-live");
  try { await agentLiveMain(flags); }
  catch {
    console.error("Scripted Agentlive stopped. See the safe progress lines; do not retry an ambiguous run.");
    process.exitCode = 1;
  }
} else {
  await legacyDemo(flags);
}

async function legacyDemo(flags: string[]) {
const live = flags.length === 1 && flags[0] === "--live-test";
if (flags.length && !live) throw new Error("Usage: pnpm demo:agent [--live-test | --scripted [--rehearse] [--base http://127.0.0.1:32xx]]");
const api = live ? null : playbackApi();
let baseUrl = process.env.PARTS_DESK_URL;
let apiKey = process.env.PARTS_DESK_API_KEY;
let http: ReturnType<typeof createServer> | undefined;
if (api) {
  console.log("PLAYBACK — synthetic kit, balance and checkout. No external calls, real payment, or compilation.");
  http = createServer(async (req, res) => {
    try {
      req.setEncoding("utf8");
      let body = "";
      for await (const chunk of req) body += chunk;
      const reply = api.handle(req.url ?? "", req.method, req.headers["x-api-key"], body ? JSON.parse(body) : null);
      res.writeHead(reply.status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
    } catch {
      res.writeHead(400).end();
    }
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert(address && typeof address !== "string");
  baseUrl = `http://127.0.0.1:${address.port}`;
  apiKey = PLAYBACK_KEY;
} else {
  assert(baseUrl && apiKey, "Set PARTS_DESK_URL and PARTS_DESK_API_KEY for a zero-balance CREEM test-mode customer.");
  console.log("LIVE TEST — only use an API backed by CREEM test mode. A human must complete checkout.");
}
const transport = new StdioClientTransport({
  command: "pnpm",
  args: ["exec", "tsx", "src/mcp/server.ts"],
  env: { PARTS_DESK_URL: baseUrl, PARTS_DESK_API_KEY: apiKey },
});
const client = new Client({ name: "firstack-demo", version: "0.1.0" });
try {
  await client.connect(transport);
  const listed = await client.listTools();
  const names = new Set(listed.tools.map(({ name }) => name));
  for (const name of ["firstack_balance", "firstack_kit", "firstack_check", "firstack_order"]) {
    assert(names.has(name), `Missing MCP tool: ${name}`);
  }
  const call = async (name: string, args: Record<string, unknown>, error = false) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 200_000 });
    assert.equal(result.isError === true, error, `${name}: unexpected MCP result ${JSON.stringify(result.content)}`);
    assert(result.structuredContent && typeof result.structuredContent === "object");
    return result.structuredContent as Record<string, unknown>;
  };

  const args = { mpn: live ? "TMP117" : PLAYBACK_MPN };
  assert.equal((await call("firstack_balance", {})).balance, 0, "Use a fresh customer with zero credits.");
  const first = await call("firstack_kit", args, true);
  assert.equal(first.http_status, 402);
  assert(typeof first.checkout_url === "string" && first.checkout_url.startsWith("https://"));
  if (!live) assert.equal(first.checkout_url, PLAYBACK_CHECKOUT);
  assert(typeof first.required === "number" && first.required > 0);
  assert.equal(first.debited, false);
  assert.deepEqual(first.retry_args, args);
  assert.equal((await call("firstack_balance", {})).balance, 0);
  console.log(`PASS: 402, no debit. ${live ? "Human: pay with the CREEM test card at" : "Inert checkout placeholder:"} ${first.checkout_url}`);

  api?.simulateHumanTopUp();
  const funded = await call("firstack_balance", { wait_seconds: live ? 120 : 5, minimum_balance: 2 * first.required });
  assert.equal(funded.minimum_met, true, "Two runs' worth of credits are needed for the pass and reversal steps.");
  const kit = await call("firstack_kit", args);
  assert.equal(kit.proven, true);
  assert(kit.circuit && Array.isArray(kit.files) && kit.files.length);
  assert.match(JSON.stringify(kit.facts), /https:\/\//);
  assert.equal((kit.billing as { reversed: boolean }).reversed, false);
  const beforeMutation = await call("firstack_balance", {});
  assert.equal(beforeMutation.balance, Number(funded.balance) - first.required);
  console.log(`PASS: ${live ? "test checkout" : "simulated top-up"} → same args → ${kit.verdict}`);

  const broken = await call("firstack_kit", { ...args, mutate: "flip-strap" });
  assert.equal(broken.proven, false);
  assert.match(String(broken.reason), /no ACK|nothing acknowledged/i);
  assert.equal((broken.billing as { reversed: boolean }).reversed, true);
  const final = await call("firstack_balance", {});
  assert.equal(final.balance, beforeMutation.balance);
  const entries = final.entries as Record<string, unknown>[];
  const reversal = entries.find((e) => e.item_id === broken.job_id && e.kind === "reverse");
  assert(reversal && entries.some((e) => e.kind === "debit" && e.item_id === broken.job_id && (!reversal.reversal_of || e.id === reversal.reversal_of)));
  console.log(`PASS: flip-strap → ${broken.reason} Debit reversed; balance restored.`);
  console.log(`RESULT: OK (${live ? "LIVE TEST" : "PLAYBACK"})`);
} finally {
  try { await transport.close(); } finally { http?.close(); }
}
}
