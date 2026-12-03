import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as review } from "@/app/api/v1/review/route";
import { getDb } from "@/lib/db";
import { parseAtoModule } from "@/lib/kit/ato-review-parse";
import { loadReviewKit, prepareReview, reviewDesignHash } from "@/lib/kit/ato-review";
import { runKit } from "@/lib/kit/kit";
import * as ledger from "@/lib/ledger";
import { firstAckReview } from "@/mcp/review-tool";
import { BASE, fakeCreem } from "./fake-creem";
import { seedReviewedKit, TMP1075_ATO, TMP1075_ROOT } from "./review-fixture";

const ATO = TMP1075_ATO;
const FLIP = ATO.replace("power.lv ~ ic.A0", "power.hv ~ ic.A0");
const parsed = (source: string) => {
  const result = parseAtoModule(source);
  if (!result.ok) throw new Error(JSON.stringify(result.unsupported));
  return result.wiring;
};

let root: string;
const globals = globalThis as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "firstack-review-test-"));
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("KIT_OUT_ROOT", root);
  seedReviewedKit(root);
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});
async function customer(credits: number) {
  const c = await ledger.ensureCustomer("review@example.com");
  if (credits) await ledger.grant(c.id, credits, "review-test");
  return c;
}
const post = (key: string, ato: string, mpn = "TMP1075") => review(new Request("http://localhost/api/v1/review", {
  method: "POST", headers: { "x-api-key": key }, body: JSON.stringify({ mpn, ato }),
}));

it("understands the complete emitted file or the sensor module without the wrapper", () => {
  const moduleOnly = ATO.split("module ESP32_Stub:")[0];
  expect(parsed(moduleOnly)).toEqual(parsed(ATO));
  expect(parsed(ATO).pins).toHaveLength(8);
  expect(parsed(ATO).passives).toMatchObject([{ kind: "capacitor" }, { kind: "resistor", value: 5000 }, { kind: "resistor", value: 5000 }]);
});

it("refuses multiple unsupported constructs and missing/stale proof before billing", async () => {
  const c = await customer(20);
  const bad = ATO.replace("import I2C", "from \"extra.ato\" import I2C").replace("3.3V +/- 5%", "5V +/- 5%");
  const reject = await post(c.api_key, bad);
  expect(reject.status).toBe(422);
  expect(await reject.json()).toMatchObject({ error: { code: "unsupported_construct" }, unsupported: expect.arrayContaining([expect.objectContaining({ line: expect.any(Number) }), expect.objectContaining({ construct: expect.stringContaining("wrapper") })]) });
  const changedSupply = ATO.replace(/assert power\.voltage within .*/, "assert power.voltage within 1V to 2V");
  const supplyResponse = await post(c.api_key, changedSupply);
  expect(supplyResponse.status).toBe(422);
  expect(await supplyResponse.json()).toMatchObject({ unsupported: [{ construct: expect.stringContaining("supply assertion") }] });
  const receipt = join(root, "kit/TMP1075/run/circuit.json");
  writeFileSync(receipt, JSON.stringify({ ...JSON.parse(readFileSync(receipt, "utf8")), fetched_at: "earlier reading" }));
  const missing = await post(c.api_key, ATO);
  expect(missing.status).toBe(428);
  expect(await missing.json()).toMatchObject({ error: "stored_kit_required", review: "refused", what_to_do: { run: "POST /api/v1/kit", mpn: "TMP1075" } });
  expect(getDb().prepare("SELECT id FROM items").all()).toEqual([]);
  expect(await ledger.balance(c.id)).toBe(20);
});

it("maps signals to physical pins, and cites each crossed pin and missing pull-up", async () => {
  const kit = (await loadReviewKit("TMP1075"))!;
  const altered = ATO.replace("signal SDA ~ pin 1", "signal SDA ~ pin 2").replace("signal SCL ~ pin 2", "signal SCL ~ pin 1").split("\n").filter((line) => !/\br2\b/.test(line)).join("\n");
  const { bus, mismatches } = prepareReview(kit, parsed(altered));
  expect(bus.device_answers).toBe(false);
  expect(bus.faults.map((fault) => fault.code)).toEqual(expect.arrayContaining(["swapped", "pullup"]));
  expect(mismatches).toEqual(expect.arrayContaining([
    expect.objectContaining({ kind: "pin", subject: "1 (SDA)", source: expect.objectContaining({ page: 4 }) }),
    expect.objectContaining({ kind: "pin", subject: "2 (SCL)", source: expect.objectContaining({ page: 4 }) }),
    expect.objectContaining({ kind: "pullup", subject: "SCL", source: expect.objectContaining({ page: 25 }) }),
  ]));
});

describe("actual native driver on the submitted wiring", () => {
  it("keeps 20 credits on the original module and refunds a flipped A0 after a real NACK", async () => {
    const c = await customer(40);
    expect(FLIP).not.toBe(ATO);
    const good = await post(c.api_key, ATO);
    expect(good.status).toBe(200);
    expect(await good.json()).toMatchObject({ review: { verdict: "contact", mismatches: [], run: { pass: true, address: "0x48" } }, ledger: { credits: 20, reversed: false, debit_tx: expect.any(String) } });
    const bad = await post(c.api_key, FLIP);
    expect(bad.status).toBe(200);
    const payload = await bad.json();
    expect(payload).toMatchObject({ review: { verdict: "no_contact", run: { pass: false, address: "0x49", tried: ["0x48"], transactions: expect.arrayContaining([expect.objectContaining({ address: 0x48, ack: false })]) } }, ledger: { credits: 20, reversed: true, reverse_tx: expect.any(String) } });
    expect(payload.review.mismatches).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "address", subject: "A0 (pin 7)", expected: "GND", actual: "SUPPLY", source: expect.objectContaining({ page: 14, span: expect.stringContaining("Table 7-2") }) }),
      expect.objectContaining({ kind: "address", subject: "7-bit I²C address", expected: "0x48 (stored driver)", actual: "0x49" }),
    ]));
    expect(JSON.stringify(payload)).not.toContain("DeviceX.cpp");
    const highPullup = ATO.replace("r2.resistance = 5kohm", "r2.resistance = 100kohm");
    expect(highPullup).not.toBe(ATO);
    expect(await (await post(c.api_key, highPullup)).json()).toMatchObject({
      review: { verdict: "mismatch", run: { pass: true }, mismatches: [{ kind: "pullup", subject: "SCL" }] }, ledger: { reversed: true },
    });
    expect(await ledger.balance(c.id)).toBe(20);
  }, 30_000);

  it("a failing advisory compiler does not change a proven kit or its stored receipt", async () => {
    const kit = join(root, "real-kit");
    cpSync(TMP1075_ROOT, kit, { recursive: true });
    const cli = join(root, "mock-ato");
    writeFileSync(cli, "#!/bin/sh\nif [ \"$1\" = --version ]; then printf '0.15.9\\n'; else printf 'electrical check failed\\n'; exit 1; fi\n", { mode: 0o700 });
    vi.stubEnv("ATO_ACCEPTANCE_CMD", cli);
    vi.stubEnv("ATO_CMD", join(root, "no-legacy-ato"));
    const result = await runKit("TMP1075", { outRoot: kit });
    expect(result.proven).toBe(true);
    expect(result.ato_check).toMatchObject({ ran: true, ok: false, version: "0.15.9" });
    expect(JSON.parse(readFileSync(join(kit, "TMP1075/run/ato-check.json"), "utf8"))).toEqual(result.ato_check);
  }, 30_000);
});

it("caps repeat failed wiring before billing and ignores comments in the quota key", async () => {
  const c = await customer(40);
  const design = reviewDesignHash("TMP1075", parsed(FLIP));
  const stmt = getDb().prepare("INSERT INTO items (id, customer_id, kind, input_json, status, verdict_json) VALUES (?, ?, 'check', ?, 'done', ?)");
  for (let i = 0; i < 10; i++) stmt.run(`prior-${i}`, c.id, JSON.stringify({ design }), '{"charged":false}');
  expect((await post(c.api_key, `# reworded comment\n${FLIP.replaceAll("n_ext_alert", "spare_alert")}`)).status).toBe(429);
  expect(await ledger.balance(c.id)).toBe(40);
});

it("does not charge a cancelled request before native work starts", async () => {
  const c = await customer(20);
  const response = await review(new Request("http://localhost/api/v1/review", {
    method: "POST", headers: { "x-api-key": c.api_key }, body: JSON.stringify({ mpn: "TMP1075", ato: ATO }), signal: AbortSignal.abort(),
  }));
  expect(response.status).toBe(408);
  expect(await ledger.balance(c.id)).toBe(20);
});

it("the MCP tool forwards review unchanged and returns the same 402 and 428 next steps", async () => {
  const c = await customer(0);
  const send: typeof fetch = async (input, init) => review(new Request(input, init));
  const cfg = { baseUrl: "http://localhost", apiKey: c.api_key, fetch: send };
  const unpaid = await firstAckReview(cfg, { mpn: "TMP1075", ato: ATO });
  expect(unpaid).toMatchObject({ isError: true, data: { http_status: 402, credits_needed: 20, checkout_url: expect.any(String) } });
  expect(unpaid.text).toContain("Nothing was debited");
  const missing = await firstAckReview(cfg, { mpn: "TMP1075N", ato: ATO });
  expect(missing).toMatchObject({ isError: true, data: { http_status: 428 } });
  expect(missing.text).toContain("firstack_kit");
});
