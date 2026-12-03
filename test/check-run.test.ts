// FirstAck check, the run: the customer's firmware compiled for the host and run on the bus their netlist
// configures; then the API's money rules and the MCP tool. Needs g++ and bubblewrap for the run tests.
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });
import { GET as getCheck, POST as postCheck } from "@/app/api/v1/check/route";
import { designHash, FREE_FAILS_PER_CUSTOMER_PER_DAY, FREE_FAILS_PER_DAY, freeFailCap, freeFailsToday, parseRequest } from "@/lib/check/api";
import { exitCode, readFirmwareDir, renderText, runCheck, type CheckResult } from "@/lib/check/check";
import { layoutFirmware } from "@/lib/check/firmware";
import { getDb } from "@/lib/db";
import * as ledger from "@/lib/ledger";
import { firstAckCheck } from "@/mcp/check-tool";
import { BASE, fakeCreem } from "./fake-creem";

const FIX = join(__dirname, "fixtures", "check");
const KIT = join(FIX, "kit");
const text = (name: string) => readFileSync(join(FIX, name), "utf8");
const SKETCH = readFirmwareDir(join(FIX, "fw", "tmpnode"));
const canRun =
  spawnSync(process.env.HOST_CXX || "/usr/bin/g++", ["--version"], { stdio: "ignore" }).status === 0 &&
  spawnSync("bwrap", ["--ro-bind", "/", "/", "--unshare-all", "/bin/true"], { stdio: "ignore" }).status === 0;

let work: string;
beforeEach(() => {
  work = mkdtempSync(join(tmpdir(), "check-test-"));
});
afterEach(() => rmSync(work, { recursive: true, force: true }));

const check = (netlist: string, firmware = SKETCH, parts = [{ ref: "U3", mpn: "TMP117" }]) => runCheck({ netlist: text(netlist), firmware, parts, kitRoot: KIT, workDir: work, pio: false });
const ids = (r: CheckResult) => r.findings.map((f) => f.id);

describe.skipIf(!canRun)("their firmware on their board", () => {
  it("clean board: contact, pins and address recorded from the run, every worked example decoded from Serial", async () => {
    const r = await check("board/tmpnode.net");
    expect(r.verdict).toBe("contact");
    expect(r.firmware.host).toBe("run");
    expect(r.firmware.wire_begin).toMatchObject({ sda: 6, scl: 7, explicit: true, where: "tmpnode.ino:18" });
    expect(r.firmware.addresses).toEqual([{ address: "0x48", ack: true, where: "tmpnode.ino:4" }]);
    expect(r.firmware.serial[0]).toBe("TMP117 id 0x0117 (ok)");
    expect(r.examples).toMatchObject({ decoded: 11, total: 11, text: "decoded 11 of 11 worked examples" });
    expect(r.findings.filter((f) => f.severity !== "info")).toEqual([]);
    expect(exitCode(r.verdict)).toBe(0);
    expect(renderText(r)).toMatch(/^CIRCUIT ENGINE check: CONTACT/);
  });
  it("strap on 3V3: the firmware's 0x48 is NACKed and the sentence says why", async () => {
    const r = await check("faults/strap_vcc.net");
    expect(r.verdict).toBe("no_contact");
    const f = r.findings.find((x) => x.id === "address_mismatch")!;
    expect(f.what).toBe("Firmware calls 0x48. On this board ADD0 is on +3V3, which selects 0x49.");
    expect(f.firmware_evidence).toEqual(["tmpnode.ino:4"]);
    expect(f.netlist_evidence).toMatchObject({ refs: ["U3"], nets: ["+3V3"] });
    expect(f.datasheet?.url).toMatch(/tmp117/);
    expect(r.firmware.addresses[0]).toMatchObject({ address: "0x48", ack: false });
    expect(exitCode(r.verdict)).toBe(1);
  });
  it("the same board is fine once the firmware calls the strapped address", async () => {
    const fixed = SKETCH.map((f) => ({ ...f, content: f.content.replace("TMP117_ADDR = 0x48", "TMP117_ADDR = 0x49") }));
    const r = await check("faults/strap_vcc.net", fixed);
    expect(r.verdict).toBe("contact");
    expect(r.examples.decoded).toBe(11);
  });
  it("exchanged lines, missing pull-ups, floating strap, module on 5 V: no contact", async () => {
    expect(ids(await check("faults/swap_sda_scl.net"))).toContain("bus_lines_swapped");
    const pull = await check("faults/no_pullups.net");
    expect(pull.verdict).toBe("no_contact");
    expect(pull.firmware.addresses[0].ack).toBe(false);
    expect((await check("faults/strap_float.net")).verdict).toBe("no_contact");
    expect(ids(await check("faults/mcu_on_5v.net"))).toContain("mcu_supply_out_of_range");
  }, 30_000);
  it("a bare Wire.begin() opens the variant's default pins: wrong on the IO6/IO7 board, right (with a warning) on IO8/IO9", async () => {
    const bare = SKETCH.map((f) => ({ ...f, content: f.content.replace("Wire.begin(PIN_SDA, PIN_SCL, 400000)", "Wire.begin()") }));
    const wrong = await check("board/tmpnode.net", bare);
    expect(wrong.verdict).toBe("no_contact");
    expect(wrong.findings.find((f) => f.id === "bus_pins_mismatch")?.what).toMatch(/without pins, which on ESP32-C3-WROOM-02 opens SDA on GPIO8 and SCL on GPIO9/);
    const right = await check("faults/i2c_on_strap_pins.net", bare);
    expect(right.verdict).toBe("contact");
    expect(ids(right).filter((id) => id === "strapping_pin")).toHaveLength(2);
  });
  it("missing decoupling is a warning beside a contact verdict", async () => {
    const r = await check("faults/no_decoupling.net");
    expect(r.verdict).toBe("contact");
    expect(ids(r)).toEqual(["decoupling_missing"]);
  });
  it("a wrong conversion in the firmware is seen in what it prints", async () => {
    const wrong = SKETCH.map((f) => ({ ...f, content: f.content.replace("0.0078125f", "0.0625f") }));
    const r = await check("board/tmpnode.net", wrong);
    expect(r.verdict).toBe("contact");
    expect(r.examples.decoded).toBeLessThan(3);
    expect(ids(r)).toContain("decode_mismatch");
  });
  it("a sketch that prints nothing usable: contact, value not observed", async () => {
    const quiet = [{ path: "q.ino", content: '#include <Wire.h>\nvoid setup() { Wire.begin(6, 7); }\nvoid loop() { Wire.beginTransmission(0x48); Wire.write(0); Wire.endTransmission(false); Wire.requestFrom(0x48, 2); Wire.read(); Wire.read(); delay(100); }\n' }];
    const r = await check("board/tmpnode.net", quiet);
    expect(r.verdict).toBe("contact");
    expect(r.examples.text).toBe("could not observe a decoded value");
  });
  it("firmware that does not build on the host core is read, not run: no verdict without a found fault", async () => {
    const lib = [{ path: "a.ino", content: '#include <Wire.h>\n#include <Adafruit_TMP117.h>\nAdafruit_TMP117 t;\nvoid setup() { Wire.begin(6, 7); Wire.beginTransmission(0x48); t.begin(); }\nvoid loop() {}\n' }];
    const r = await check("board/tmpnode.net", lib);
    expect(r.verdict).toBe("cannot_judge");
    expect(r.firmware.host).toBe("read");
    expect(r.cannot_judge[0]).toMatch(/does not build against the host Arduino core/);
    // ...but a fault the reading finds is still a fault.
    const found = await check("faults/strap_vcc.net", lib);
    expect(found.verdict).toBe("no_contact");
    expect(found.findings[0].what).toMatch(/Firmware calls 0x48\. On this board ADD0 is on \+3V3, which selects 0x49\./);
  });
  it("a sketch that waits forever is stopped and still reported", async () => {
    const stuck = [{ path: "s.ino", content: '#include <Wire.h>\nvoid setup() { Wire.begin(6, 7); Wire.beginTransmission(0x48); if (Wire.endTransmission() != 0) { while (true) {} } }\nvoid loop() {}\n' }];
    const r = await check("faults/strap_vcc.net", stuck);
    expect(r.verdict).toBe("no_contact");
    expect(r.firmware.host_detail).toMatch(/stopped after 2 s/);
  }, 20_000);
  it("the firmware cannot read outside its work directory or reach the network", async () => {
    const nosy = [{ path: "n.ino", content: `#include <Wire.h>\n#include <cstdio>\nvoid setup() { Wire.begin(6, 7); FILE *f = fopen("${join(process.env.HOME ?? "/root", ".bashrc")}", "r"); Serial.println(f ? "HOME READABLE" : "home hidden"); FILE *g = fopen("/usr/escape-test", "w"); Serial.println(g ? "SYSTEM WRITABLE" : "system read-only"); }\nvoid loop() {}\n` }];
    const r = await check("board/tmpnode.net", nosy);
    expect(r.firmware.serial).toEqual(["home hidden", "system read-only"]);
    expect(r.firmware.sandbox).toMatch(/bubblewrap/);
  });
});

describe("cannot judge, without running", () => {
  it("unknown part, unknown MCU, not a netlist", async () => {
    const part = await check("board/tmpnode.net", SKETCH, [{ ref: "U3", mpn: "BME280" }]);
    expect(part.verdict).toBe("cannot_judge");
    expect(part.cannot_judge[0]).toMatch(/no stored facts for BME280.*Parts we hold facts for: TMP117/);
    expect(exitCode(part.verdict)).toBe(2);
    const other = await runCheck({ netlist: text("board/tmpnode.net").replaceAll("ESP32-C3-WROOM-02", "STM32F103C8Tx"), firmware: SKETCH, parts: [{ ref: "U3", mpn: "TMP117" }], kitRoot: KIT, workDir: work, pio: false });
    expect(other.cannot_judge[0]).toMatch(/no supported MCU found/);
    const junk = await runCheck({ netlist: "hello", firmware: SKETCH, parts: [{ ref: "U3", mpn: "TMP117" }], kitRoot: KIT, workDir: work, pio: false });
    expect(junk.cannot_judge[0]).toMatch(/could not be read/);
  });
  it("lays out a PlatformIO project and an Arduino sketch", () => {
    expect(layoutFirmware([{ path: "src/main.cpp", content: "void setup(){} void loop(){}" }, { path: "lib/X/X.cpp", content: "" }, { path: "include/x.h", content: "" }, { path: "../evil.cpp", content: "" }])).toMatchObject({ kind: "platformio", units: ["src/main.cpp", "lib/X/X.cpp"] });
    expect(layoutFirmware(SKETCH)).toMatchObject({ kind: "arduino", units: ["__sketch.cpp"], main: "tmpnode.ino" });
  });
  it("refuses bad uploads", () => {
    const ok = { netlist: "(export)", firmware_files: [{ path: "a.ino", content: "" }], parts: { U3: "TMP117" } };
    expect(parseRequest(ok).ok).toBe(true);
    expect(parseRequest({ netlist: "(export)", firmware: ok.firmware_files, parts: [{ ref: "U3", mpn: "TMP117" }], mcu: "U2" })).toMatchObject({ ok: true, input: { parts: [{ ref: "U3", mpn: "TMP117" }], mcu: "U2" } });
    expect(parseRequest({ ...ok, firmware_files: [{ path: "../a.ino", content: "" }] })).toMatchObject({ ok: false });
    expect(parseRequest({ ...ok, firmware_files: [{ path: "/etc/a.ino", content: "" }] })).toMatchObject({ ok: false });
    expect(parseRequest({ ...ok, firmware_files: [{ path: "a.ino", content: "x".repeat(300_001) }] })).toMatchObject({ ok: false });
    expect(parseRequest({ ...ok, netlist: "x".repeat(2_000_001) })).toMatchObject({ ok: false });
    expect(parseRequest({ ...ok, parts: { "U3; rm": "TMP117" } })).toMatchObject({ ok: false });
    expect(parseRequest({ ...ok, parts: {} })).toMatchObject({ ok: false });
  });
});

// ---------- the API and its money ----------
describe("POST /api/v1/check", () => {
  const globals = globalThis as unknown as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
  let creem: ReturnType<typeof fakeCreem>;
  let root: string;
  beforeEach(() => {
    creem = fakeCreem();
    vi.stubGlobal("fetch", creem.fetchMock);
    vi.stubEnv("CREEM_API_KEY", "test-key");
    vi.stubEnv("CREEM_API_BASE", BASE);
    vi.stubEnv("DATABASE_PATH", ":memory:");
    root = mkdtempSync(join(tmpdir(), "check-api-"));
    cpSync(KIT, join(root, "kit"), { recursive: true });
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
    const c = await ledger.ensureCustomer(`check-${Math.random().toString(36).slice(2)}@example.com`);
    if (credits) await ledger.grant(c.id, credits, "test");
    return c;
  };
  const post = (key: string, body: unknown) => postCheck(new Request("http://localhost/api/v1/check", { method: "POST", headers: { "x-api-key": key, "content-type": "application/json" }, body: JSON.stringify(body) }));
  const body = (netlist: string, parts: Record<string, string> = { U3: "TMP117" }) => ({ netlist: text(netlist), firmware_files: SKETCH, parts });

  it("needs a key", async () => {
    expect((await postCheck(new Request("http://localhost/api/v1/check", { method: "POST", body: "{}" }))).status).toBe(401);
  });
  it("zero balance: 402 with the checkout link, nothing run", async () => {
    const c = await customer(0);
    const response = await post(c.api_key, body("board/tmpnode.net"));
    expect(response.status).toBe(402);
    const json = (await response.json()) as { required: number; checkout_url: string };
    expect(json.required).toBe(20);
    expect(json.checkout_url).toMatch(/^https?:/);
  });
  it("cannot judge before running: answered without any debit, even at zero balance", async () => {
    const c = await customer(0);
    const response = await post(c.api_key, body("board/tmpnode.net", { U3: "BME280" }));
    expect(response.status).toBe(200);
    const json = (await response.json()) as { check: CheckResult; ledger: { credits: number; debit_tx: string | null } };
    expect(json.check.verdict).toBe("cannot_judge");
    expect(json.ledger).toMatchObject({ credits: 0, debit_tx: null });
    expect(ledger.entries(c.id).filter((e) => e.kind === "debit")).toHaveLength(0);
  });
  it.skipIf(!canRun)("a found fault is reversed with the reason; contact keeps the debit", async () => {
    const c = await customer(50);
    const fault = (await (await post(c.api_key, body("faults/strap_vcc.net"))).json()) as { check: CheckResult; ledger: { reversed: boolean; reason: string; debit_tx: string } };
    expect(fault.check.verdict).toBe("no_contact");
    expect(fault.ledger).toMatchObject({ credits: 20, reversed: true });
    expect(fault.ledger.reason).toMatch(/^no contact: /);
    expect(await ledger.balance(c.id)).toBe(50);
    const clean = (await (await post(c.api_key, body("board/tmpnode.net"))).json()) as { check: CheckResult; ledger: { reversed: boolean } };
    expect(clean.check.verdict).toBe("contact");
    expect(clean.ledger.reversed).toBe(false);
    expect(await ledger.balance(c.id)).toBe(30);
  });
  it("the same failing design is free ten times a day, then 429; another design still runs", async () => {
    const c = await customer(50);
    const parsed = parseRequest(body("faults/strap_vcc.net"));
    if (!parsed.ok) throw new Error(parsed.message);
    const design = designHash(parsed.input);
    const insert = getDb().prepare("INSERT INTO items (id, customer_id, kind, input_json, status, verdict_json) VALUES (?, ?, 'check', ?, 'done', ?)");
    for (let i = 0; i < FREE_FAILS_PER_DAY; i++) insert.run(`chk_cap_${c.id}_${i}`, c.id, JSON.stringify({ design }), JSON.stringify({ charged: false }));
    expect(freeFailsToday(c.id, design)).toBe(FREE_FAILS_PER_DAY);
    const response = await post(c.api_key, body("faults/strap_vcc.net"));
    expect(response.status).toBe(429);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe("free_checks_used");
    expect(ledger.entries(c.id).filter((e) => e.kind === "debit")).toHaveLength(0);
    const other = parseRequest(body("board/tmpnode.net"));
    if (!other.ok) throw new Error(other.message);
    expect(freeFailsToday(c.id, designHash(other.input))).toBe(0);
  });
  it("editing a byte does not reset the free failures: a customer cap counts every design", async () => {
    const c = await customer(50);
    const insert = getDb().prepare("INSERT INTO items (id, customer_id, kind, input_json, status, verdict_json) VALUES (?, ?, 'check', ?, 'done', ?)");
    for (let i = 0; i < FREE_FAILS_PER_CUSTOMER_PER_DAY; i++) insert.run(`chk_all_${c.id}_${i}`, c.id, JSON.stringify({ design: `edited-${i}` }), JSON.stringify({ charged: false }));
    expect(freeFailCap(c.id, "edited-new", "Change the netlist")).toMatch(/across all designs/);
    const response = await post(c.api_key, body("board/tmpnode.net"));
    expect(response.status).toBe(429);
    expect(ledger.entries(c.id).filter((e) => e.kind === "debit")).toHaveLength(0);
  });
  it.skipIf(!canRun)("cannot judge after the run started: the debit is reversed with the reason", async () => {
    const c = await customer(20);
    const lib = [{ path: "a.ino", content: '#include <Wire.h>\n#include <NoSuchLibrary.h>\nvoid setup() { Wire.begin(6, 7); Wire.beginTransmission(0x48); }\nvoid loop() {}\n' }];
    const json = (await (await post(c.api_key, { ...body("board/tmpnode.net"), firmware_files: lib })).json()) as { check: CheckResult; ledger: { reversed: boolean; reason: string; reverse_tx: string } };
    expect(json.check.verdict).toBe("cannot_judge");
    expect(json.ledger.reversed).toBe(true);
    expect(json.ledger.reason).toMatch(/cannot judge: the firmware could not be run/);
    expect(await ledger.balance(c.id)).toBe(20);
    expect(ledger.entries(c.id).find((e) => e.kind === "reverse")?.cause).toMatch(/cannot judge/);
  });
  it("GET lists what is supported", async () => {
    const c = await customer(0);
    const json = (await (await getCheck(new Request("http://localhost/api/v1/check", { headers: { "x-api-key": c.api_key } }))).json()) as { price: number; supported: { mcu_modules: string[]; parts: string[] } };
    expect(json.price).toBe(20);
    expect(json.supported.parts).toEqual(["TMP117"]);
    expect(json.supported.mcu_modules).toContain("ESP32-C3-WROOM-02");
  });
});

describe("MCP firstack_check", () => {
  const cfg = (fetchImpl: typeof fetch) => ({ baseUrl: "http://firstack.test", apiKey: "k", fetch: fetchImpl });
  it("reads the files from paths and posts them", async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ id: "chk_1", check: { verdict: "no_contact", summary: "No contact: Firmware calls 0x48. On this board ADD0 is on +3V3, which selects 0x49.", findings: [{ id: "address_mismatch" }], cannot_judge: [] }, ledger: { credits: 20, debit_tx: "tx", reverse_tx: "rx", reversed: true, reason: "no contact: Firmware calls 0x48." } });
    }) as typeof fetch;
    const out = await firstAckCheck(cfg(fetchImpl), { netlist_path: join(FIX, "faults/strap_vcc.net"), firmware_dir: join(FIX, "fw/tmpnode"), parts: { U3: "TMP117" }, mcu_ref: "U2" });
    expect(out.isError).toBe(false);
    expect(out.text).toMatch(/selects 0x49[\s\S]*Not charged: the debit of 20 credits was reversed/);
    expect(sent.mcu_ref).toBe("U2");
    expect((sent.firmware_files as { path: string }[])[0].path).toBe("tmpnode.ino");
    expect(String(sent.netlist)).toMatch(/^\(export/);
  });
  it("402 hands the checkout link to the human", async () => {
    const fetchImpl = (async () => Response.json({ required: 100, balance: 0, checkout_url: "https://pay.test/x" }, { status: 402 })) as typeof fetch;
    const out = await firstAckCheck(cfg(fetchImpl), { netlist: "(export)", firmware_files: [{ path: "a.ino", content: "" }], parts: { U3: "TMP117" } });
    expect(out.isError).toBe(true);
    expect(out.text).toMatch(/Nothing was debited[\s\S]*https:\/\/pay\.test\/x/);
  });
});
