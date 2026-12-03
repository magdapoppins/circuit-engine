// Order key: the design hash, the signed key, the mock order route, the agent flow through the MCP/CLI client and
// the expiry on a Keenable Monitor webhook. The run tests need g++ and bubblewrap, like check-run.test.ts.
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });
import { POST as postOrder } from "@/app/api/v1/order/route";
import { POST as postMonitor } from "@/app/api/v1/orderkey/monitor/route";
import { POST as postOrderKey } from "@/app/api/v1/orderkey/route";
import { readFirmwareDir, type CheckResult } from "@/lib/check/check";
import { getDb } from "@/lib/db";
import { createKitMonitors } from "@/lib/history/monitors";
import * as ledger from "@/lib/ledger";
import { firstAckOrder } from "@/lib/orderkey/client";
import { fixtureElectrical } from "@/lib/orderkey/electrical";
import { handleMonitorEvents, recheckPart } from "@/lib/orderkey/expiry";
import { changedSince, fingerprint, normaliseNetlist } from "@/lib/orderkey/hash";
import { issueKey, validateKey } from "@/lib/orderkey/keys";
import { ORDER_DESCRIPTION } from "@/lib/orderkey/mcp";
import { MOCK_NOTE, parseOrder } from "@/lib/orderkey/order";
import { BASE, fakeCreem } from "./fake-creem";

const FIX = join(__dirname, "fixtures", "check");
const KIT = join(FIX, "kit");
const text = (name: string) => readFileSync(join(FIX, name), "utf8");
const SKETCH = readFirmwareDir(join(FIX, "fw", "tmpnode"));
/** The fix the agent makes on the strap_vcc board: the address the straps select. */
const FIXED = SKETCH.map((f) => ({ ...f, content: f.content.replace("TMP117_ADDR = 0x48", "TMP117_ADDR = 0x49") }));
const PARTS = [{ ref: "U3", mpn: "TMP117" }];
// The demo board: the same ESP32-C3 board with U3 re-pinned as a TMP1075 (fixtures/orderkey/gen.py), A0 on +3V3.
const OK_FIX = join(__dirname, "fixtures", "orderkey");
const NET75 = readFileSync(join(OK_FIX, "tmp1075node.net"), "utf8");
const SKETCH75 = readFirmwareDir(join(OK_FIX, "fw", "tmp1075node"));
const FIXED75 = SKETCH75.map((f) => ({ ...f, content: f.content.replace("TMP1075_ADDR = 0x48", "TMP1075_ADDR = 0x49") }));
const canRun =
  spawnSync(process.env.HOST_CXX || "/usr/bin/g++", ["--version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "/bin/true"], { stdio: "ignore" }).status === 0;

const SMALL = `(export (version "E") (components (comp (ref "R1") (value "4k7")) (comp (ref "U1") (value "TMP117")))
 (nets (net (code "1") (name "/SDA") (node (ref "R1") (pin "1")) (node (ref "U1") (pin "6")))
       (net (code "2") (name "GND") (node (ref "U1") (pin "2")) (node (ref "R1") (pin "2")))))`;
const SHUFFLED = `(export (version "E")
 (nets (net (code "7") (name "GND") (node (ref "R1") (pin "2")) (node (ref "U1") (pin "2")))
       (net (code "9") (name "/SDA") (node (ref "U1") (pin "6")) (node (ref "R1") (pin "1"))))
 (components (comp (ref "U1") (value "TMP117")) (comp (ref "R1") (value "4k7"))))`;

describe("design hash", () => {
  const fw = [{ path: "a.ino", content: "void setup(){}\n" }, { path: "b.h", content: "#define X 1\n" }];
  const design = (over: Partial<Parameters<typeof fingerprint>[0]> = {}) => fingerprint({ netlist: SMALL, firmware: fw, parts: [{ ref: "U1", mpn: "TMP117" }], ...over });
  it("is the same for a reordered netlist, reordered files, CRLF line endings and a reordered mapping", () => {
    expect(normaliseNetlist(SHUFFLED)).toBe(normaliseNetlist(SMALL));
    const base = design();
    expect(base.design_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(design({ netlist: SHUFFLED, firmware: [...fw].reverse().map((f) => ({ ...f, content: f.content.replace(/\n/g, "\r\n") })) }).design_hash).toBe(base.design_hash);
    const two = [{ ref: "U1", mpn: "TMP117" }, { ref: "U4", mpn: "tmp117" }];
    expect(design({ parts: two }).design_hash).toBe(design({ parts: [...two].reverse().map((p) => ({ ...p, mpn: p.mpn.toUpperCase() })) }).design_hash);
  });
  it("changes with a connection, a value, a firmware byte or the mapping, and says which", () => {
    const base = design();
    const moved = design({ netlist: SMALL.replace('(pin "6")', '(pin "5")') });
    expect(changedSince(base, moved)).toEqual(["netlist"]);
    expect(changedSince(base, design({ netlist: SMALL.replace("4k7", "10k") }))).toEqual(["netlist"]);
    expect(changedSince(base, design({ firmware: [fw[0], { path: "b.h", content: "#define X 2\n" }] }))).toEqual(["firmware file b.h"]);
    expect(changedSince(base, design({ firmware: [fw[0]] }))).toEqual(["firmware file b.h (removed)"]);
    expect(changedSince(base, design({ parts: [{ ref: "U1", mpn: "TMP116" }] }))).toEqual(["part mapping"]);
    expect(changedSince(base, design())).toEqual([]);
    // Only the combined hash given: same design, same hash; a different one cannot name the file.
    expect(fingerprint({ netlist: SMALL, firmware_hash: base.firmware, parts: [{ ref: "U1", mpn: "TMP117" }] }).design_hash).toBe(base.design_hash);
    expect(changedSince(base, fingerprint({ netlist: SMALL, firmware_hash: "0".repeat(64), parts: [{ ref: "U1", mpn: "TMP117" }] }))[0]).toMatch(/^firmware \(only its hash/);
  });
  it("refuses an order body without firmware or with an unreadable netlist", () => {
    expect(parseOrder({ netlist: SMALL, parts: { U1: "TMP117" } })).toMatchObject({ ok: false });
    expect(parseOrder({ netlist: "hello", firmware_hash: "0".repeat(64), parts: { U1: "TMP117" } })).toMatchObject({ ok: false });
    expect(parseOrder({ netlist: SMALL, firmware_hash: "0".repeat(64), parts: { U1: "TMP117" } }, "fak_x")).toMatchObject({ ok: true, key: "fak_x" });
  });
});

const fixtureInput = { netlist: NET75, parts: [{ ref: "U3", mpn: "TMP1075" }], firmware: SKETCH75 };
const fixtureReport = {
  kind: "advisory", model: "ideal_rc", fixture: "order_fixture",
  note: expect.stringMatching(/both lines, not fabrication yield.*Fm\+\) is unsupported.*no loaded MCU VOL guarantee/),
  pullup_ohm: 4700,
  draws: 100_000_000,
  rise_ns: { min: 28.373887099716484, max: 357.51097745642767 },
  max_load_ma_at_0_4_v: 0.6605823068309069,
  modes: { standard: 100_000_000, fast: 98_398_964, fast_plus: 22_007_528 },
  receipt: { path: "out/busmc/gpu.json", job_id: "37830", backend: "cupy", node: "chili" },
};

describe("fixture electrical advisory", () => {
  const advisory = (over: Partial<Parameters<typeof fingerprint>[0]> = {}) => {
    const input = { ...fixtureInput, ...over };
    return fixtureElectrical(fingerprint(input), input);
  };
  it("returns only the order_fixture receipt for the known netlist and mapping, independent of firmware", () => {
    expect(advisory()).toEqual(fixtureReport);
    expect(advisory({ mcu: "U2", parts: [{ ref: "U3", mpn: "tmp1075dr" }], firmware: FIXED75 })).toEqual(fixtureReport);
  });
  it("suppresses the receipt for different pull-ups, mappings and MCU references", () => {
    expect(advisory({ netlist: NET75.replaceAll('(value "4k7")', '(value "10k")') })).toBeUndefined();
    expect(advisory({ parts: PARTS })).toBeUndefined();
    expect(advisory({ parts: [{ ref: "U4", mpn: "TMP1075" }] })).toBeUndefined();
    expect(advisory({ parts: [...fixtureInput.parts, ...PARTS] })).toBeUndefined();
    expect(advisory({ mcu: "U1" })).toBeUndefined();
  });
  it.each(["contact", "no_contact"])("adds client output without changing the order flow on %s", async (verdict) => {
    const passed = verdict === "contact";
    const electrical = advisory();
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      check: { verdict, summary: "Check summary.", findings: [], electrical },
      ledger: { credits: 20, debit_tx: "debit", reversed: !passed },
      order_key: passed ? { key: "test-key" } : null,
      order_key_note: "No key.",
    })).mockResolvedValueOnce(Response.json({ order: "mock-accepted", design_hash: "d".repeat(64) }));
    const result = await firstAckOrder({ baseUrl: "http://localhost", apiKey: "test", fetch }, {
      netlist: NET75, parts: { U3: "TMP1075" }, firmware_files: SKETCH75, run_check: true,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "http://localhost/api/v1/orderkey", ...(passed ? ["http://localhost/api/v1/order"] : []),
    ]);
    expect(result.isError).toBe(!passed);
    expect(result.data?.electrical).toEqual(fixtureReport);
    expect(result.text).toContain(passed ? "Charged 20 credits.\nOrder key: test-key" : "Not charged: the debit of 20 credits was reversed (a check is paid only when it passes).\nNo key.");
    expect(result.text).toContain("Electrical advisory (Order key fixture only)");
    expect(result.text).toContain("Modeled rise-and-load counts (both lines, out of 100,000,000 draws)");
  });
  it("keeps an issued key and accepted order visible if the advisory is malformed", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
      check: { verdict: "contact", summary: "Check summary.", findings: [], electrical: { ...advisory(), rise_ns: null } },
      order_key: { key: "test-key" },
    })).mockResolvedValueOnce(Response.json({ order: "mock-accepted", design_hash: "d".repeat(64) }));
    const result = await firstAckOrder({ baseUrl: "http://localhost", apiKey: "test", fetch }, {
      netlist: NET75, parts: { U3: "TMP1075" }, firmware_files: FIXED75, run_check: true,
    });
    expect(result).toMatchObject({ isError: false, data: { key: "test-key", status: "mock_accepted" } });
    expect(result.text).not.toContain("Electrical advisory");
  });
});

// ---------- everything below uses the app database and the stand-in CREEM ----------
const globals = globalThis as unknown as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
let creem: ReturnType<typeof fakeCreem>;
let root: string;
beforeEach(() => {
  creem = fakeCreem();
  vi.stubGlobal("fetch", creem.fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("ORDERKEY_SECRET", "test-secret-of-enough-length");
  root = mkdtempSync(join(tmpdir(), "orderkey-"));
  cpSync(KIT, join(root, "kit"), { recursive: true });
  cpSync(join(OK_FIX, "kit"), join(root, "kit"), { recursive: true });
  vi.stubEnv("KIT_OUT_ROOT", root);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const customer = async (credits: number) => {
  const c = await ledger.ensureCustomer(`order-${Math.random().toString(36).slice(2)}@example.com`);
  if (credits) await ledger.grant(c.id, credits, `test-${c.id}`);
  return c;
};
const json = (url: string, key: string, body: unknown) => new Request(url, { method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body) });
const order = (key: string, body: unknown) => postOrder(json("http://localhost/api/v1/order", key, body));
const design = (netlist = "faults/strap_vcc.net", firmware = FIXED) => ({ netlist: text(netlist), firmware_files: firmware, parts: { U3: "TMP117" } });
const stored = (netlist = "faults/strap_vcc.net", firmware = FIXED) => ({ netlist: text(netlist), firmware, parts: PARTS });

describe("the key", () => {
  it("holds for its design and its customer only; a tampered key, another customer's key and no secret do not", async () => {
    const a = await customer(0);
    const b = await customer(0);
    const input = stored();
    const fp = fingerprint(input);
    const { key, id } = issueKey(a.id, fp, input, "chk_1");
    expect(key).toMatch(/^fak_ok_[0-9a-f]{18}\.[A-Za-z0-9_-]{43}$/);
    expect(validateKey(key, a.id, fp)).toMatchObject({ status: "valid", id, design_hash: fp.design_hash });
    expect(validateKey(key, b.id, fp).status).toBe("invalid");
    expect(validateKey(`${key.slice(0, -1)}${key.endsWith("A") ? "B" : "A"}`, a.id, fp).status).toBe("invalid");
    expect(validateKey("fak_ok_000000000000000000." + "A".repeat(43), a.id, fp).status).toBe("invalid");
    expect(validateKey("license-123", a.id, fp).status).toBe("invalid");
    const changed = fingerprint(stored("faults/strap_vcc.net", SKETCH));
    expect(validateKey(key, a.id, changed)).toMatchObject({ status: "design_changed", changed: ["firmware file tmpnode.ino"] });
    vi.stubEnv("ORDERKEY_SECRET", "");
    expect(() => validateKey(key, a.id, fp)).toThrow(/ORDERKEY_SECRET/);
    expect(() => issueKey(a.id, fp, input, null)).toThrow(/ORDERKEY_SECRET/);
  });
});

describe("POST /api/v1/order (mock)", () => {
  it("needs a customer key; without an order key: 402 until funded, then 428 with what to do", async () => {
    expect((await postOrder(new Request("http://localhost/api/v1/order", { method: "POST", body: "{}" }))).status).toBe(401);
    const c = await customer(5);
    const refused = await order(c.api_key, design());
    expect(refused.status).toBe(402);
    expect(await refused.json()).toMatchObject({
      error: "payment_required", credits_needed: 20, balance: 5, shortfall: 15, retry_after_payment: true,
      checkout_url: expect.stringMatching(/^https:\/\/creem\.io\/test\/checkout\//),
    });
    await ledger.grant(c.id, 15, "payment");
    const funded = await order(c.api_key, design());
    expect(funded.status).toBe(428);
    const body = await funded.json();
    expect(body).toMatchObject({
      error: "order_key_required", next: expect.stringContaining("POST /api/v1/orderkey"),
      order: "refused", mock: MOCK_NOTE, design_hash: expect.stringMatching(/^[0-9a-f]{64}$/),
      what_to_do: { run: "POST /api/v1/orderkey", price: 20, balance: 20 },
    });
    expect(body).not.toHaveProperty("checkout_url");
    expect(ledger.entries(c.id).filter((entry) => entry.kind === "debit")).toHaveLength(0);
  });
  it("200 for the exact design, by files or by firmware hash; 409 with the changed file; 403 for a key that is not theirs", async () => {
    const c = await customer(0);
    const input = stored();
    const fp = fingerprint(input);
    const { key } = issueKey(c.id, fp, input, "chk_1");
    const ok = await order(c.api_key, { ...design(), key });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ order: "mock-accepted", design_hash: fp.design_hash, mock: MOCK_NOTE });
    expect((await order(c.api_key, { netlist: input.netlist, firmware_hash: fp.firmware, parts: { U3: "TMP117" }, key })).status).toBe(200);

    const firmware = await order(c.api_key, { ...design("faults/strap_vcc.net", SKETCH), key });
    expect(firmware.status).toBe(409);
    const changed = (await firmware.json()) as { error: { message: string }; changed: string[]; passed_hash: string };
    expect(changed.error.message).toBe("design changed since it passed: re-run the check. Changed: firmware file tmpnode.ino.");
    expect(changed.passed_hash).toBe(fp.design_hash);
    const netlist = await order(c.api_key, { ...design("board/tmpnode.net"), key });
    expect(netlist.status).toBe(409);
    expect(((await netlist.json()) as { changed: string[] }).changed).toEqual(["netlist"]);

    const other = await customer(0);
    expect((await order(other.api_key, { ...design(), key })).status).toBe(403);
    expect((await order(c.api_key, { ...design(), key: "fak_made-up" })).status).toBe(403);
    // Nothing above cost anything.
    expect(ledger.entries(c.id).filter((e) => e.kind === "debit")).toHaveLength(0);
  });
});

/** The client's fetch, routed to the route handlers. */
const routed = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const request = new Request(url, init);
  return url.endsWith("/api/v1/order") ? postOrder(request) : postOrderKey(request);
}) as typeof fetch;

it("a funded mock order without a key tells the agent to run the check, not to top up", async () => {
  const c = await customer(20);
  const outcome = await firstAckOrder({ baseUrl: "http://localhost", apiKey: c.api_key, fetch: routed }, design());
  expect(outcome).toMatchObject({ isError: true, data: { http_status: 428, status: "order_key_required" } });
  expect(outcome.text).toContain("run_check: true");
  expect(outcome.text).not.toContain("checkout");
});

describe.skipIf(!canRun)("the agent's flow: order -> 402 -> pay -> fail with the bus trace -> fix -> pass -> key -> order accepted", () => {
  it("runs end to end on the TMP1075 board with A0 strapped to 3V3 and firmware calling 0x48", async () => {
    const said: string[] = [];
    const say = (call: string, outcome: { text: string }) => said.push(`> ${call}`, outcome.text, "");
    const c = await customer(0);
    const cfg = { baseUrl: "http://localhost", apiKey: c.api_key, fetch: routed };
    const board = { netlist: NET75, parts: { U3: "TMP1075" } };
    const SKETCH = SKETCH75;
    const FIXED = FIXED75;

    const noKey = await firstAckOrder(cfg, { ...board, firmware_files: SKETCH });
    say("firstack_order({netlist_path, firmware_dir, parts: {U3: \"TMP1075\"}})", noKey);
    expect(noKey).toMatchObject({ isError: true, data: { http_status: 402, status: "payment_required", credits_needed: 20, retry_after_payment: true } });
    expect(noKey.text).toMatch(/^Payment required, HTTP 402: the check costs 20 credits/);
    expect(noKey.text).toMatch(/pay at https:\/\/creem\.io\/test\/checkout\//);

    const unpaid = await firstAckOrder(cfg, { ...board, firmware_files: SKETCH, run_check: true });
    say("firstack_order({..., run_check: true})", unpaid);
    expect(unpaid).toMatchObject({ isError: true, data: { status: "payment_required", required: 20, balance: 0 } });

    await ledger.grant(c.id, 200, "paid"); // the human paid the test checkout

    const failed = await firstAckOrder(cfg, { ...board, firmware_files: SKETCH, run_check: true });
    said.push("(the human pays the test checkout; here: ledger.grant of 200 credits on the stand-in CREEM)", "");
    say("firstack_order({..., run_check: true})", failed);
    expect(failed).toMatchObject({ isError: true, data: { verdict: "no_contact", order: "refused" } });
    expect(failed.text).toMatch(/Firmware calls 0x48\. On this board A2 is on GND, A1 is on GND, A0 is on \+3V3, which selects 0x49\./);
    expect(failed.text).toMatch(/Bus trace \(simulated\):\n\s+\S+\s+W 0x48 NACK/);
    expect(failed.text).toMatch(/Not charged: the debit of 20 credits was reversed[^\n]*\nNo key: the check found a fault\./);
    expect(failed.text).toContain("Electrical advisory (Order key fixture only)");
    expect(failed.data?.electrical).toEqual(fixtureReport);
    expect(failed.data).not.toHaveProperty("key");

    const passed = await firstAckOrder(cfg, { ...board, firmware_files: FIXED, run_check: true });
    said.push("(the agent edits tmp1075node.ino:3 to 0x49)", "");
    say("firstack_order({..., run_check: true})", passed);
    expect(passed.isError).toBe(false);
    expect(passed.data).toMatchObject({ verdict: "contact", status: "mock_accepted", order: "mock-accepted", http_status: 200 });
    const key = String(passed.data?.key);
    expect(passed.text).toContain(`Charged 20 credits.\nOrder key: ${key}\nOrder accepted`);
    expect(passed.text).toMatch(/Order accepted \(mock order: nothing is manufactured\)/);
    expect(passed.text).toMatch(/never "the board will work"/);
    expect(passed.text).toContain("Electrical advisory (Order key fixture only)");
    expect(passed.data?.electrical).toEqual(failed.data?.electrical);
    expect(await ledger.balance(c.id)).toBe(180); // the failed check was reversed, the pass kept 20

    // The key is good again for the same files, without a check ...
    expect((await firstAckOrder(cfg, { ...board, firmware_files: FIXED, key })).isError).toBe(false);
    // ... and refuses the moment the firmware is edited back.
    const edited = await firstAckOrder(cfg, { ...board, firmware_files: SKETCH, key });
    said.push("(the firmware is edited back to 0x48 after the pass)", "");
    say("firstack_order({..., key})", edited);
    expect(edited).toMatchObject({ isError: true, data: { http_status: 409, status: "design_changed", changed: ["firmware file tmp1075node.ino"] } });
    expect(edited.text).toMatch(/design changed since it passed: re-run the check/);
    // ORDERKEY_TRANSCRIPT=file: what the agent saw, for docs/orderkey.md.
    if (process.env.ORDERKEY_TRANSCRIPT) writeFileSync(process.env.ORDERKEY_TRANSCRIPT, said.join("\n"));
  });
  it("no key on a check that cannot be judged, and no charge", async () => {
    const c = await customer(100);
    const response = await postOrderKey(json("http://localhost/api/v1/orderkey", c.api_key, { ...design(), parts: { U3: "BME280" } }));
    const body = (await response.json()) as { check: CheckResult; order_key: unknown };
    expect(body.check.verdict).toBe("cannot_judge");
    expect(body.order_key).toBeNull();
    expect(await ledger.balance(c.id)).toBe(100);
  });
});

// ---------- expiry ----------
const WH_KEY = Buffer.alloc(32, 0x5a);
/** A watch as history/monitors.ts stores it after registering a Monitor with a webhook. */
function watch(id: string, part: string) {
  createKitMonitors({ db: getDb() });
  getDb().prepare("INSERT INTO history_watches (id, kit_id, url, signing_secret, created_at) VALUES (?, ?, ?, ?, ?)").run(id, part, "https://www.ti.com/lit/ds/symlink/tmp117.pdf", `whsec_${WH_KEY.toString("base64")}`, new Date().toISOString());
}
/** A fake Keenable Monitor webhook, signed the way acceptMonitorWebhook verifies. */
function webhook(monitorId: string, runId: string, eventId = `evt_${runId}`): Request {
  const body = JSON.stringify({ id: eventId, type: "monitor.page.changed", data: { monitor_id: monitorId, run: { id: runId }, page: { url: "https://example.org" } } });
  const timestamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", WH_KEY).update(`${eventId}.${timestamp}.${body}`).digest("base64");
  return new Request("http://localhost/api/v1/orderkey/monitor", { method: "POST", headers: { "webhook-id": eventId, "webhook-timestamp": String(timestamp), "webhook-signature": `v1,${digest}` }, body });
}
const verdict = (v: CheckResult["verdict"], summary: string) => (async () => ({ verdict: v, summary }) as CheckResult) as unknown as typeof import("@/lib/check/check").runCheck;

describe("expiry on a datasheet change", () => {
  it("re-runs the stored check of the designs using the part: no_contact revokes, cannot_judge and other parts do not", async () => {
    const c = await customer(0);
    const input = stored();
    const fp = fingerprint(input);
    const first = issueKey(c.id, fp, input, "chk_1");
    const seen: string[] = [];
    const run = (v: CheckResult["verdict"]) => (async (given: { parts: { mpn: string }[] }) => { seen.push(given.parts[0].mpn); return { verdict: v, summary: `${v} on re-run` } as CheckResult; }) as unknown as typeof import("@/lib/check/check").runCheck;

    expect(await recheckPart("BME280", { run: run("no_contact") })).toEqual([]);
    expect(await recheckPart("TMP117", { run: run("cannot_judge") })).toMatchObject([{ key_id: first.id, verdict: "cannot_judge", revoked: false }]);
    expect(await recheckPart("TMP117", { run: (async () => { throw new Error("no compiler"); }) as unknown as typeof import("@/lib/check/check").runCheck })).toMatchObject([{ verdict: "error", revoked: false }]);
    expect(validateKey(first.key, c.id, fp).status).toBe("valid");
    expect(await recheckPart("TMP117AIDRVR", { run: run("no_contact"), staged: true })).toMatchObject([{ key_id: first.id, verdict: "no_contact", revoked: true }]);
    expect(seen).toEqual(["TMP117", "TMP117"]);
    const after = validateKey(first.key, c.id, fp);
    expect(after).toMatchObject({ status: "revoked" });
    expect(after.status === "revoked" && after.reason).toMatch(/^staged revision for TMP117AIDRVR; the stored check was run again: no_contact on re-run/);
    // A revoked key is not re-run again.
    expect(await recheckPart("TMP117", { run: run("no_contact") })).toEqual([]);
  });
  it("a monitor event is handled once, and only for keys issued before it", async () => {
    const c = await customer(0);
    const input = stored();
    const fp = fingerprint(input);
    watch("mon_tmp117", "TMP117");
    getDb().prepare("INSERT INTO history_watch_events (watch_id, run_id, webhook_event_id, source, recorded_at) VALUES ('mon_tmp117', 'run_old', NULL, 'poll', ?)").run(new Date(Date.now() - 60_000).toISOString());
    const { key } = issueKey(c.id, fp, input, "chk_1");
    const handled = await handleMonitorEvents({ run: verdict("no_contact", "x") });
    expect(handled).toMatchObject([{ part: "TMP117", run_id: "run_old", reruns: [] }]);
    expect(await handleMonitorEvents({ run: verdict("no_contact", "x") })).toEqual([]);
    expect(validateKey(key, c.id, fp).status).toBe("valid");
  });
  it("the webhook route refuses an unsigned call and a wrong operator key", async () => {
    watch("mon_tmp117", "TMP117");
    const forged = webhook("mon_tmp117", "run_1");
    forged.headers.set("webhook-signature", `v1,${Buffer.alloc(32).toString("base64")}`);
    expect((await postMonitor(forged)).status).toBe(401);
    vi.stubEnv("KIT_ADMIN_KEY", "operator-key");
    expect((await postMonitor(new Request("http://localhost/api/v1/orderkey/monitor", { method: "POST", headers: { "x-admin-key": "guess" }, body: '{"mpn":"TMP117"}' }))).status).toBe(401);
  });
  it.skipIf(!canRun)("a fake Monitor webhook after a staged revision of the stored facts: the real re-run fails, the key is revoked, the order answers 410", async () => {
    const c = await customer(0);
    const input = stored("board/tmpnode.net", SKETCH); // ADD0 on GND, firmware calls 0x48: passes today
    const fp = fingerprint(input);
    const { key, id } = issueKey(c.id, fp, input, "chk_1");
    const body = { netlist: input.netlist, firmware_files: SKETCH, parts: { U3: "TMP117" }, key };
    watch("mon_tmp117", "TMP117");

    // The page changed but the facts did not: the re-run passes and the key stays.
    const unchanged = await postMonitor(webhook("mon_tmp117", "run_1"));
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({ handled: [{ part: "TMP117", run_id: "run_1", reruns: [{ key_id: id, verdict: "contact", revoked: false }] }] });
    expect((await order(c.api_key, body)).status).toBe(200);

    // Staged revision (ours, for the test): the address table now gives ADD0 = GND the address 0x49.
    const path = join(root, "kit", "TMP117", "base.json");
    const base = JSON.parse(readFileSync(path, "utf8")) as { circuit_facts: { address_table: { address: number; straps: Record<string, string> }[] } };
    for (const row of base.circuit_facts.address_table) row.address = row.address === 72 ? 73 : row.address === 73 ? 72 : row.address;
    writeFileSync(path, JSON.stringify(base));

    const changed = await postMonitor(webhook("mon_tmp117", "run_2"));
    expect(await changed.json()).toMatchObject({ handled: [{ run_id: "run_2", reruns: [{ key_id: id, verdict: "no_contact", revoked: true }] }] });
    const refused = await order(c.api_key, body);
    expect(refused.status).toBe(410);
    expect(((await refused.json()) as { error: { message: string } }).error.message).toMatch(/revoked: datasheet page changed for TMP117 \(Keenable monitor run run_2\); the stored check was run again: No contact: Firmware calls 0x48\./);
    // The same delivery again changes nothing.
    expect((await (await postMonitor(webhook("mon_tmp117", "run_2"))).json())).toEqual({ handled: [] });
  });
  it.skipIf(!canRun)("the operator's staged re-check says 'staged revision'", async () => {
    const c = await customer(0);
    const input = stored("board/tmpnode.net", SKETCH);
    issueKey(c.id, fingerprint(input), input, "chk_1");
    vi.stubEnv("KIT_ADMIN_KEY", "operator-key");
    const response = await postMonitor(new Request("http://localhost/api/v1/orderkey/monitor", { method: "POST", headers: { "x-admin-key": "operator-key" }, body: JSON.stringify({ mpn: "TMP117" }) }));
    expect(await response.json()).toMatchObject({ label: "staged revision", part: "TMP117", reruns: [{ verdict: "contact", revoked: false }] });
  });
});

it("the MCP order tool differentiates the free mock order from the paid simulation check", () => {
  expect(ORDER_DESCRIPTION).toContain("mock order is free and nothing is manufactured");
  expect(ORDER_DESCRIPTION).toContain("20 credits only on a pass");
});
