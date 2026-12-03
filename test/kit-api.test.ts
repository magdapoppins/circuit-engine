// The kit API under attack (research/c-engineer.md, findings 1, 2, 3, 5a, 7, 8): two runs at once, the shared
// store, part-number spelling, breaks that do not apply, retries and lost jobs, and who gets the files.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getJob } from "@/app/api/v1/kit/[id]/route";
import { GET as getStored, POST as postKit } from "@/app/api/v1/kit/route";
import { getDb } from "@/lib/db";
import { agree, buildSpec, exampleFacts, identityFacts, mapFacts, measurementFacts, operationFacts, type Spec } from "@/lib/driver/spec";
import { sweepStaleKitJobs } from "@/lib/kit/billing";
import { buildFacts, busFacts, decouplingFacts, pinFacts, type CircuitFacts } from "@/lib/kit/facts";
import type { KitJob } from "@/lib/kit/job";
import { applicableMutations, documentIsAbout, MUTATIONS, normaliseMpn, runKit, type KitOptions, type KitRun } from "@/lib/kit/kit";
import * as ledger from "@/lib/ledger";
import { runStage } from "@/lib/run-stage";
import { BASE, fakeCreem } from "./fake-creem";

// Tests that are about the route, not the gate, replace the run; the others use the real one.
const runner = vi.hoisted(() => ({ fake: null as null | ((mpn: string, options: Record<string, unknown>) => Promise<unknown>), facts: null as unknown }));
vi.mock("@/lib/kit/kit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/kit/kit")>();
  return { ...actual, runKit: (mpn: string, options: KitOptions = {}) => (runner.fake ? (runner.fake(mpn, options as Record<string, unknown>) as Promise<KitRun>) : actual.runKit(mpn, options)) };
});
// A generation reads the circuit facts over the network; here they come from the fixture.
vi.mock("@/lib/kit/facts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/kit/facts")>();
  return { ...actual, extractCircuitFacts: async () => ({ facts: runner.facts, raw_runs: [], seconds: 0, keenable_usd: 0 }) };
});

// ---------- the fixture part (the same TMP117-like part as test/kit.test.ts) ----------
const pinsRaw = {
  package: "WSON-6",
  pins: [
    { number: "1", name: "SCL", role: "i2c_scl", function: "Serial clock", tie_when_minimal: "bus" },
    { number: "2", name: "GND", role: "ground", function: "Ground", tie_when_minimal: "ground" },
    { number: "3", name: "ALERT", role: "alert_or_interrupt_output", function: "Open-drain alert", tie_when_minimal: "open" },
    { number: "4", name: "ADD0", role: "i2c_address_select", function: "Address select", tie_when_minimal: "either_supply_or_ground" },
    { number: "5", name: "V+", role: "supply", function: "Supply voltage", tie_when_minimal: "supply" },
    { number: "6", name: "SDA", role: "i2c_sda", function: "Serial data", tie_when_minimal: "bus" },
  ],
};
const row = (address_hex: string, connect_to: string) => ({ address_hex, variant: "", pin_levels: [{ pin_name: "ADD0", connect_to }] });
const busRaw = {
  supply_pins: [{ pin_name: "V+", min_v: 1.8, max_v: 3.6, abs_max_v: 4 }],
  i2c_pullups_required: true,
  i2c_pullup_ohm: 5000,
  i2c_address_pins: ["ADD0"],
  i2c_address_table: [row("0x48", "GND"), row("0x49", "SUPPLY"), row("0x4A", "SDA"), row("0x4B", "SCL")],
};
const capRaw = { decoupling: [{ supply_pin_name: "V +", stated: true, value: "0.1 µF", placement_note: "close to V+" }] };
const meta = { mpn: "ACM1234", source_url: "https://acme.example/acm1234.pdf", fetched_at: "2026-12-03T10:00:00Z" };
const twice = <T>(value: T) => [value, value];
const fixtureFacts = (pins = pinsRaw): CircuitFacts => buildFacts(meta, [twice(pinFacts(pins)), twice(busFacts(busRaw)), twice(decouplingFacts(capRaw))]);
/** The same part in a package without the ALERT pin: nothing spare to ground, like TMP118. */
const noSparePin = { package: "X2SON-5", pins: pinsRaw.pins.filter((pin) => pin.name !== "ALERT") };
function fixtureSpec(): Spec {
  const identity = { manufacturer: "Acme Sensors", bus: "I2C", i2c_addresses_hex: ["0x48", "0x49"], protocol: "register_pointer", register_width_bits: 16, multi_byte_lsb_first: false, supply_min_v: 1.8, supply_max_v: 3.6 };
  const map = { registers: [{ name: "TEMP", address_hex: "0x00", width_bits: 16, access: "R", reset_value_hex: "0x8000", bit_fields: [] }, { name: "CONFIG", address_hex: "0x01", width_bits: 16, access: "RW", reset_value_hex: "0x0220", bit_fields: [] }], commands: [] };
  const operation = { power_up_ms: 2, conversion_time_ms: 15.5, start_writes: [], crc: { present: false, polynomial_hex: "", init_hex: "", xor_out_hex: "" } };
  const measurement = { quantity: "Temperature", unit: "°C", register_address_hex: "0x00", command_code_hex: "", byte_offset: 0, n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 0, signed: true, linear: true, scale_numerator: 0.0078125, scale_denominator: 1, offset: 0, formula: "" };
  const example = (raw_hex: string, expected_value: number) => ({ quantity: "temperature", unit: "°C", register_address_hex: "0x00", command_code_hex: "", raw_hex, expected_value, quote: "table 7-1" });
  const examples = { worked_examples: [example("0x0C80", 25), example("0xF380", -25), example("0x0001", 0.0078125)] };
  const runs = [twice(identityFacts(identity)), twice(mapFacts(map)), twice(operationFacts(operation)), twice(measurementFacts({ measurements: [measurement] })), twice(exampleFacts(examples))].map(agree);
  return buildSpec({ mpn: meta.mpn, datasheet_url: meta.source_url, fetched_at: meta.fetched_at }, { agreed: new Map(runs.flatMap((r) => [...r.agreed])), disputed: runs.flatMap((r) => r.disputed) });
}
const HEADER = `#pragma once
#include <Arduino.h>
#include <Wire.h>
class DeviceX {
 public:
  bool begin(TwoWire &wire = Wire, uint8_t address = 0x48);
  bool read_temperature(float &value);
 private:
  TwoWire *_wire = nullptr;
  uint8_t _address = 0x48;
};
`;
const SOURCE = `#include "DeviceX.h"
bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  _wire = &wire; _address = address;
  _wire->beginTransmission(_address);
  return _wire->endTransmission() == 0;
}
bool DeviceX::read_temperature(float &value) {
  delay(17);
  _wire->beginTransmission(_address); _wire->write((uint8_t)0x00);
  if (_wire->endTransmission() != 0) return false;
  if (_wire->requestFrom(_address, (uint8_t)2) != 2) return false;
  uint16_t raw = (uint16_t)(_wire->read() << 8); raw |= (uint16_t)_wire->read();
  value = (int16_t)raw * 0.0078125f;
  return true;
}
`;
const SKETCH = `#include <Arduino.h>
#include <Wire.h>
#include <DeviceX.h>
DeviceX sensor;
void setup() {
  Serial.begin(115200);
  Wire.begin();
  if (!sensor.begin()) { Serial.println("not found"); while (true) delay(1000); }
}
void loop() { float t; if (sensor.read_temperature(t)) Serial.println(t); delay(1000); }
`;
const FILES = [{ path: "DeviceX.h", content: HEADER }, { path: "DeviceX.cpp", content: SOURCE }, { path: "examples/Basic/Basic.ino", content: SKETCH }, { path: "README.md", content: "wiring\n" }];
const driverEvidence = { compiled: true, proven: true, verdict: "proven against the datasheet in simulation", reason: "", keenable: { usd: 0 }, seconds: { total: 0 } };

let hasCompiler = true;
try {
  execFileSync("g++", ["--version"], { stdio: "ignore" });
} catch {
  hasCompiler = false;
}

// ---------- one server's worth of state per test ----------
const globals = globalThis as unknown as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
let creem: ReturnType<typeof fakeCreem>;
let root: string;
const kitRoot = () => join(root, "kit");

beforeEach(() => {
  creem = fakeCreem();
  vi.stubGlobal("fetch", creem.fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  root = mkdtempSync(join(tmpdir(), "kit-api-"));
  vi.stubEnv("KIT_OUT_ROOT", root);
  vi.stubEnv("ATO_CMD", "/nonexistent/ato"); // circuit compile is skipped, as on a machine without atopile
  vi.stubEnv("PIO_CMD", "true");
  vi.stubEnv("KIT_ADMIN_KEY", "");
  runner.fake = null;
  runner.facts = fixtureFacts();
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const generator = { provider: "verda", model: "fixture-model", seconds: 2, tokens_in: 30, tokens_out: 20, tokens: 50 };

/** The stored kit of the fixture part, as a generation leaves it. */
function storeKit(mpn = "ACM1234", facts = fixtureFacts(), receipt?: typeof generator) {
  const base = {
    mpn, spec: fixtureSpec(), files: FILES, driver_evidence: { ...driverEvidence, generator: receipt }, driver_dir: join(kitRoot(), "_driver", mpn),
    circuit_facts: facts, circuit_error: null, seconds: { driver: 0, circuit_facts: 0 }, keenable_usd: { driver: 0, circuit: 0 }, ato_cache: null,
  };
  mkdirSync(join(kitRoot(), mpn), { recursive: true });
  writeFileSync(join(kitRoot(), mpn, "base.json"), JSON.stringify(base));
}

/** A finished driver run on disk, as `pnpm driver` leaves it (what `--driver-dir` reuses). */
function driverRunDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "kit-api-driver-"));
  writeFileSync(join(dir, "spec.json"), JSON.stringify(fixtureSpec()));
  writeFileSync(join(dir, "evidence.json"), JSON.stringify(driverEvidence));
  for (const file of FILES) {
    mkdirSync(join(dir, "library", file.path, ".."), { recursive: true });
    writeFileSync(join(dir, "library", file.path), file.content);
  }
  return dir;
}

async function customerWith(credits: number) {
  const customer = await ledger.ensureCustomer(`c${Math.random()}@example.com`);
  if (credits > 0) await ledger.grant(customer.id, credits, `seed-${customer.id}`);
  return customer;
}
const post = (key: string, body: unknown, headers: Record<string, string> = {}) =>
  postKit(new Request("http://localhost/api/v1/kit", { method: "POST", headers: { "x-api-key": key, ...headers }, body: JSON.stringify(body) }));
const stored = (key: string, mpn: string) => getStored(new Request(`http://localhost/api/v1/kit?mpn=${encodeURIComponent(mpn)}`, { headers: { "x-api-key": key } }));
const poll = (key: string, id: string) => getJob(new Request(`http://localhost/api/v1/kit/${id}`, { headers: { "x-api-key": key } }), { params: Promise.resolve({ id }) });
type Answer = { job: KitJob & { result: (KitRun & { files_released?: boolean }) | null }; ledger: { reversed: boolean; debit_tx: string | null }; files_released?: boolean };
async function finished(key: string, id: string): Promise<Answer> {
  for (let i = 0; i < 600; i++) {
    const answer = (await (await poll(key, id)).json()) as Answer;
    // The provider's terms: what a datasheet lookup cost us never reaches an API answer.
    expect(JSON.stringify(answer)).not.toMatch(/keenable_usd|"keenable"/);
    if (answer.job.status !== "running") return answer;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`job ${id} did not finish`);
}
const debits = (customerId: string) => (getDb().prepare("SELECT COUNT(*) AS n FROM ledger WHERE customer_id = ? AND kind = 'debit'").get(customerId) as { n: number }).n;
const reversals = (customerId: string) => (getDb().prepare("SELECT COUNT(*) AS n FROM ledger WHERE customer_id = ? AND kind = 'reverse'").get(customerId) as { n: number }).n;

/** A run's answer without running anything. */
function fakeRun(mpn: string, proven: boolean, reason = "first contact failed"): KitRun {
  const part = { pass: proven, reason: proven ? "ok" : reason };
  return {
    mpn, proven, facts: { driver: fixtureSpec(), circuit: fixtureFacts() }, circuit: null, ato: "module Example:\n" + "    line\n".repeat(80), svg: "<svg/>",
    driver: { files: FILES.map((f) => ({ ...f, content: f.content + "// more\n".repeat(60) })), evidence: null },
    gate: { compile: part, checks: part, firstContact: part, examples: part } as unknown as KitRun["gate"],
    evidence: { mpn, mutate: null, mutation_applied: "changed", keenable_usd: { driver: 0.01, circuit: 0.01, total: 0.02 }, proven, verdict: proven ? "proven against the datasheet in simulation" : `not proven: ${reason}` } as unknown as KitRun["evidence"],
  };
}
/** A fake run that waits until the test lets it go. */
function heldRun(proven = true) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const calls: { mpn: string; options: Record<string, unknown> }[] = [];
  runner.fake = async (mpn, options) => {
    calls.push({ mpn, options });
    await gate;
    return fakeRun(mpn, proven);
  };
  return { calls, release };
}

// ---------- 1: two runs of one part at once ----------
describe.skipIf(!hasCompiler)("two simultaneous runs of the same part", () => {
  it("both finish proven, each debit kept, with the original generator receipt", async () => {
    storeKit("ACM1234", fixtureFacts(), generator);
    const [a, b] = await Promise.all([customerWith(100), customerWith(100)]);
    const [first, second] = await Promise.all([post(a.api_key, { mpn: "ACM1234" }), post(b.api_key, { mpn: "ACM1234" })]);
    expect([first.status, second.status]).toEqual([202, 202]);
    const ids = [((await first.json()) as Answer).job.id, ((await second.json()) as Answer).job.id];
    expect(ids[0]).not.toBe(ids[1]);
    const [one, two] = await Promise.all([finished(a.api_key, ids[0]), finished(b.api_key, ids[1])]);
    expect([one.job.error, two.job.error]).toEqual([null, null]);
    expect([one.job.proven, two.job.proven]).toEqual([true, true]);
    expect([one.ledger.reversed, two.ledger.reversed]).toEqual([false, false]);
    expect([one, two].map(({ job }) => job.result?.provenance)).toEqual([{ generator }, { generator }]);
  }, 120_000);

  it("reaches the sensor while the independent circuit compiler is still waiting", async () => {
    storeKit();
    const marker = join(root, "native-complete");
    const compiler = join(root, "fake-ato.cjs");
    writeFileSync(compiler, `#!${process.execPath}
const fs = require('node:fs');
const marker = ${JSON.stringify(marker)};
const timer = setTimeout(() => process.exit(1), 8000);
const check = () => {
  if (!fs.existsSync(marker)) return;
  clearTimeout(timer);
  watcher.close();
  console.log('✓ Verify electrical design [done]');
};
const watcher = fs.watch(${JSON.stringify(root)}, check);
check();
`, { mode: 0o700 });
    vi.stubEnv("ATO_CMD", compiler);
    // The test can also run on hosts with atopile installed: use the fake circuit compiler only.
    const run = await runKit("ACM1234", { outRoot: kitRoot(), onProgress(event) {
      if (event.kind === "gate" && event.gate === "firstContact" && event.pass) writeFileSync(marker, "done");
    } });
    expect(run.gate.compile.circuit.ato?.stages_passed).toContain("Verify electrical design");
    expect(run.gate.firstContact.pass).toBe(true);
  });

  it("four runs started in the same tick, a break among them, all get their own right answer", async () => {
    storeKit("ACM1234", fixtureFacts(), generator);
    const runs = await Promise.all([runKit("ACM1234", { outRoot: kitRoot() }), runKit("ACM1234", { outRoot: kitRoot() }), runKit("ACM1234", { outRoot: kitRoot(), mutate: "flip-strap" }), runKit("ACM1234", { outRoot: kitRoot() })]);
    expect(runs.map((r) => r.proven)).toEqual([true, true, false, true]);
    expect(runs.map((r) => r.provenance)).toEqual(runs.map(() => ({ generator })));
    expect(runs[2].evidence.verdict).toMatch(/^not proven: first contact failed/);
  }, 120_000);
});

// ---------- 2: the shared store ----------
describe("the kit store cannot be written by a public request", () => {
  it("refuses fresh and datasheet_url without the admin key, and debits nothing", async () => {
    const held = heldRun();
    const customer = await customerWith(300);
    for (const body of [{ mpn: "ACM1234", fresh: true }, { mpn: "ACM1234", datasheet_url: "https://acme.example/other.pdf" }]) {
      const response = await post(customer.api_key, body);
      expect(response.status).toBe(403);
      expect(((await response.json()) as { error: { code: string } }).error.code).toBe("forbidden");
    }
    vi.stubEnv("KIT_ADMIN_KEY", "admin-secret");
    expect((await post(customer.api_key, { mpn: "ACM1234", fresh: true }, { "x-admin-key": "wrong" })).status).toBe(403);
    expect(held.calls).toHaveLength(0);
    expect(debits(customer.id)).toBe(0);

    const allowed = await post(customer.api_key, { mpn: "ACM1234", fresh: true, datasheet_url: "https://acme.example/acm1234.pdf" }, { "x-admin-key": "admin-secret" });
    expect(allowed.status).toBe(202);
    await vi.waitFor(() => expect(held.calls).toHaveLength(1));
    expect(held.calls[0].options).toMatchObject({ fresh: true, datasheetUrl: "https://acme.example/acm1234.pdf" });
    held.release();
    await finished(customer.api_key, ((await allowed.json()) as Answer).job.id);
  });

  it("a public run of a stored part never asks for a new generation", async () => {
    const held = heldRun();
    const customer = await customerWith(100);
    const response = await post(customer.api_key, { mpn: "ACM1234" });
    await vi.waitFor(() => expect(held.calls).toHaveLength(1));
    expect(held.calls[0].options.fresh).toBeFalsy();
    expect(held.calls[0].options.datasheetUrl).toBeUndefined();
    held.release();
    await finished(customer.api_key, ((await response.json()) as Answer).job.id);
  });

  it("knows when a document is about the part", () => {
    const tmp117 = { title: "TMP117 High-Accuracy, Low-Power, Digital Temperature Sensor With SMBus- and I2C-Compatible Interface", part_numbers: ["TMP117", "TMP117M", "TMP117N"] };
    expect(documentIsAbout("TMP117", tmp117)).toBe(true);
    expect(documentIsAbout("TMP117AIDRVR", tmp117)).toBe(true);
    expect(documentIsAbout("TMP117", { title: "TMP117x ±0.1°C Digital Temperature Sensor", part_numbers: [] })).toBe(true);
    expect(documentIsAbout("SHT40", { title: "Datasheet SHT4x: 4th generation relative humidity and temperature sensor", part_numbers: [] })).toBe(true);
    expect(documentIsAbout("SHT40-AD1B", { title: null, part_numbers: ["SHT40", "SHT41", "SHT45"] })).toBe(true);
    expect(documentIsAbout("ICM-42688-P", { title: "ICM-42688-P Datasheet", part_numbers: [] })).toBe(true);
    expect(documentIsAbout("CRITIC-NOT-A-PART-1", { title: "TMP1075 Temperature Sensor With I2C and SMBus Interface", part_numbers: ["TMP1075", "TMP1075N"] })).toBe(false);
    expect(documentIsAbout("TMP117", { title: "TMP118 Ultra-Small Digital Temperature Sensor", part_numbers: ["TMP118"] })).toBe(false);
    expect(documentIsAbout("TMP107", { title: "TMP1075 Temperature Sensor", part_numbers: ["TMP1075"] })).toBe(false);
    expect(documentIsAbout("TMP1075", { title: "TMP107 Daisy-Chain Temperature Sensor", part_numbers: ["TMP107"] })).toBe(false);
    expect(documentIsAbout("TMP117", { title: null, part_numbers: [] })).toBe(false);
  });

  it.skipIf(!hasCompiler)("a generation from another part's datasheet is refused and leaves nothing in the store", async () => {
    const identify = async () => ({ title: "ACM1234 digital temperature sensor", part_numbers: ["ACM1234"] });
    const run = await runKit("CRITIC-NOT-A-PART-1", { outRoot: kitRoot(), driverDir: driverRunDir(), identify });
    expect(run.proven).toBe(false);
    expect(run.evidence.verdict).toBe("not proven: the document found is not this part's datasheet");
    expect(run.driver.files).toEqual([]);
    expect(run.facts).toEqual({ driver: null, circuit: null });
    expect(existsSync(kitRoot()) ? readdirSync(kitRoot()) : []).toEqual([]);
    // The run ended early, and its evidence with the stop reason is kept beside the store, not in it.
    const partial = JSON.parse(readFileSync(join(`${kitRoot()}-attempts`, "CRITIC-NOT-A-PART-1", "evidence.json"), "utf8")) as { partial: boolean; proven: boolean; stopped_early: { stage: string; reason: string } };
    expect(partial).toMatchObject({ partial: true, proven: false, stopped_early: { stage: "datasheet identity", reason: "the document found is not this part's datasheet" } });

    // The same generation for the part the document is about is stored, and a later wrong document cannot replace it.
    const good = await runKit("acm1234", { outRoot: kitRoot(), driverDir: driverRunDir(), identify });
    expect(good.proven).toBe(true);
    expect(existsSync(join(kitRoot(), "ACM1234", "base.json"))).toBe(true);
    const customer = await customerWith(0);
    const before = (await (await stored(customer.api_key, "ACM1234")).json()) as { kit: { generated_at: string } };
    const wrong = await runKit("ACM1234", { outRoot: kitRoot(), driverDir: driverRunDir(), fresh: true, identify: async () => ({ title: "TMP118", part_numbers: ["TMP118"] }) });
    expect(wrong.evidence.verdict).toBe("not proven: the document found is not this part's datasheet");
    expect((await (await stored(customer.api_key, "ACM1234")).json()) as unknown).toEqual(before);
    expect((await runKit("ACM1234", { outRoot: kitRoot() })).proven).toBe(true);
    expect(readdirSync(kitRoot()).sort()).toEqual(["ACM1234", "_driver"]);
  }, 120_000);

  it("a wrong-document run through the API is reversed", async () => {
    runner.fake = async (mpn) => ({ ...fakeRun(mpn, false, "the document found is not this part's datasheet"), driver: { files: [], evidence: null } });
    const customer = await customerWith(100);
    const response = await post(customer.api_key, { mpn: "CRITIC-NOT-A-PART-1" });
    const answer = await finished(customer.api_key, ((await response.json()) as Answer).job.id);
    expect(answer.job.proven).toBe(false);
    expect(answer.ledger.reversed).toBe(true);
    expect(await ledger.balance(customer.id)).toBe(100);
  });
});

// ---------- 3: part-number spelling ----------
describe("part numbers are normalised at every entry", () => {
  it("trims, uppercases and reads every dash as a hyphen", () => {
    expect(normaliseMpn("  tmp117 ")).toBe("TMP117");
    expect(normaliseMpn("icm‑42688–p")).toBe("ICM-42688-P");
    expect(normaliseMpn("sht 40")).toBe("SHT40");
  });

  it("lowercase finds the stored kit on GET, runs it on POST and is the store key", async () => {
    storeKit();
    const held = heldRun();
    const customer = await customerWith(100);
    const found = await stored(customer.api_key, " acm1234 ");
    expect(found.status).toBe(200);
    expect(((await found.json()) as { kit: { mpn: string } }).kit.mpn).toBe("ACM1234");

    const response = await post(customer.api_key, { mpn: " acm1234" });
    const { job } = (await response.json()) as Answer;
    expect(job.mpn).toBe("ACM1234");
    await vi.waitFor(() => expect(held.calls).toHaveLength(1));
    expect(held.calls[0].mpn).toBe("ACM1234");
    held.release();
    await finished(customer.api_key, job.id);
    expect((getDb().prepare("SELECT input_json FROM items WHERE id = ?").get(job.id) as { input_json: string }).input_json).toBe('{"mpn":"ACM1234"}');
  });

  it.skipIf(!hasCompiler)("the run itself uses the stored kit for a lowercase part number", async () => {
    storeKit();
    const run = await runKit("acm1234", { outRoot: kitRoot() });
    expect(run.proven).toBe(true);
    expect(run.mpn).toBe("ACM1234");
    expect(readdirSync(kitRoot())).toEqual(["ACM1234"]);
  }, 60_000);
});

// ---------- 5a: a break that does not apply ----------
describe("a break that does not apply to the part", () => {
  it("answers 400 with the breaks that do apply, runs nothing and debits nothing", async () => {
    storeKit("ACM1234", fixtureFacts(noSparePin));
    const held = heldRun();
    const customer = await customerWith(100);
    const applicable = applicableMutations("ACM1234", kitRoot())!;
    const not = MUTATIONS.filter((m) => !applicable.includes(m));
    expect(not).toEqual(["spare-pin-grounded"]);
    expect(applicable).toContain("flip-strap");

    const response = await post(customer.api_key, { mpn: "ACM1234", mutate: "spare-pin-grounded" });
    expect(response.status).toBe(400);
    const { error } = (await response.json()) as { error: { code: string; message: string; applicable: string[] } };
    expect(error.code).toBe("mutation_not_applicable");
    expect(error.applicable).toEqual(applicable);
    expect(held.calls).toHaveLength(0);
    expect(debits(customer.id)).toBe(0);

    const none = await post(customer.api_key, { mpn: "NOTSTORED1", mutate: "flip-strap" });
    expect(none.status).toBe(400);
    expect(((await none.json()) as { error: { applicable: string[] } }).error.applicable).toEqual([]);
    expect(debits(customer.id)).toBe(0);
  });

  it("a run whose break changed nothing is never called proven", async () => {
    storeKit();
    runner.fake = async (mpn) => ({ ...fakeRun(mpn, true), evidence: { ...fakeRun(mpn, true).evidence, mutate: "flip-strap", mutation_applied: null } });
    const customer = await customerWith(100);
    const response = await post(customer.api_key, { mpn: "ACM1234", mutate: "flip-strap" });
    const answer = await finished(customer.api_key, ((await response.json()) as Answer).job.id);
    expect(answer.job.proven).toBe(false);
    expect(answer.job.status).toBe("error");
    expect(answer.ledger.reversed).toBe(true);
  });
});

// ---------- 7: retries, double clicks, lost jobs ----------
describe("one debit per run, however the client behaves", () => {
  it("the same Idempotency-Key, sent twice at once and once later, is one job and one debit", async () => {
    const held = heldRun();
    const customer = await customerWith(300);
    const key = { "Idempotency-Key": "retry-1" };
    const [a, b] = await Promise.all([post(customer.api_key, { mpn: "ACM1234" }, key), post(customer.api_key, { mpn: "ACM1234" }, key)]);
    const ids = [((await a.json()) as Answer).job.id, ((await b.json()) as Answer).job.id];
    expect(ids[0]).toBe(ids[1]);
    held.release();
    await finished(customer.api_key, ids[0]);
    const later = await post(customer.api_key, { mpn: "ACM1234" }, key);
    expect(((await later.json()) as Answer).job).toMatchObject({ id: ids[0], status: "done" });
    expect(held.calls).toHaveLength(1);
    expect(debits(customer.id)).toBe(1);
    expect(await ledger.balance(customer.id)).toBe(200);

    const other = await post(customer.api_key, { mpn: "OTHER1" }, key);
    expect(other.status).toBe(409);
  });

  it("a timed-out break is cannot judge, and repeating its key neither debits nor reverses twice", async () => {
    storeKit();
    const actual = await vi.importActual<typeof import("@/lib/kit/kit")>("@/lib/kit/kit");
    const source = driverRunDir();
    let requests = 0;
    runner.fake = (mpn, options) => {
      requests++;
      return actual.runKit(mpn, { ...options, fresh: true, driverDir: source, identify: () =>
        runStage("confirm datasheet identity", 15, () => new Promise<never>(() => {})),
      });
    };
    const customer = await customerWith(100);
    const headers = { "Idempotency-Key": "timed-out-break" };
    const input = { mpn: "ACM1234", mutate: "flip-strap" };
    const one = ((await (await post(customer.api_key, input, headers)).json()) as Answer).job;
    const answer = await finished(customer.api_key, one.id);
    expect(answer.job).toMatchObject({ status: "done", proven: false, error: null, result: { evidence: { cannot_judge: "cannot judge: confirm datasheet identity timed out" } } });
    expect(answer).toMatchObject({ ledger: { reversed: true }, files_released: false });
    expect(((await (await post(customer.api_key, input, headers)).json()) as Answer).job.id).toBe(one.id);
    expect([requests, debits(customer.id), reversals(customer.id)]).toEqual([1, 1, 1]);
    expect(await ledger.balance(customer.id)).toBe(100);
    expect(existsSync(join(kitRoot(), "ACM1234", "base.json"))).toBe(true);
  });

  it("without a key, a second POST for the same part returns the running job", async () => {
    const held = heldRun();
    const customer = await customerWith(300);
    const [a, b] = await Promise.all([post(customer.api_key, { mpn: "ACM1234" }), post(customer.api_key, { mpn: "acm1234" })]);
    const c = await post(customer.api_key, { mpn: "ACM1234" });
    const ids = await Promise.all([a, b, c].map(async (r) => ((await r.json()) as Answer).job.id));
    expect(new Set(ids).size).toBe(1);
    expect(held.calls).toHaveLength(1);
    expect(debits(customer.id)).toBe(1);

    // Another customer's run of the same part is their own.
    const stranger = await customerWith(100);
    const theirs = ((await (await post(stranger.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    expect(theirs).not.toBe(ids[0]);
    held.release();
    await Promise.all([finished(customer.api_key, ids[0]), finished(stranger.api_key, theirs)]);
  });

  it("a client that hung up before the answer gets that run on retry, not a second debit", async () => {
    const held = heldRun();
    const customer = await customerWith(300);
    const first = ((await (await post(customer.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    held.release();
    // The client is gone: nobody polls. Wait for the job to settle without reading it as the customer.
    await vi.waitFor(() => expect((getDb().prepare("SELECT status FROM items WHERE id = ?").get(first) as { status: string }).status).toBe("done"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    const retry = (await (await post(customer.api_key, { mpn: "ACM1234" })).json()) as Answer & { reused: boolean };
    expect(retry.job.id).toBe(first);
    expect(retry.reused).toBe(true);
    expect(debits(customer.id)).toBe(1);

    // Once the answer was received, the next POST is a new run.
    expect((await finished(customer.api_key, first)).job.proven).toBe(true);
    const next = ((await (await post(customer.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    expect(next).not.toBe(first);
    await finished(customer.api_key, next);
    expect(debits(customer.id)).toBe(2);
  });

  it("a debit whose job died with the server is reversed by the sweep and on the next request", async () => {
    const customer = await customerWith(300);
    const dead = spawnSync("true").pid!; // a process id that is no longer running
    const lost = (id: string) => {
      const job = { id, status: "running", mpn: "ACM1234", mutate: null, created_at: new Date().toISOString(), finished_at: null, progress: [], proven: null, verdict: null, error: null, result: null, gate: {}, svg: null, mutation_applied: null, cached: null, generated_at: null, runner_pid: dead };
      mkdirSync(join(root, "kit-jobs"), { recursive: true });
      writeFileSync(join(root, "kit-jobs", `${id}.json`), JSON.stringify(job));
    };
    const one = "kit_00000000000000a1";
    await ledger.charge(customer.id, one, ledger.KIT_RUN_CREDITS, { kind: "kit", input: { mpn: "ACM1234" }, status: "running" });
    lost(one);
    expect(await ledger.balance(customer.id)).toBe(200);

    expect(await sweepStaleKitJobs()).toEqual([one]);
    expect(await ledger.balance(customer.id)).toBe(300);
    expect(await sweepStaleKitJobs()).toEqual([]);
    const answer = (await (await poll(customer.api_key, one)).json()) as Answer;
    expect(answer.job).toMatchObject({ status: "error", proven: false });
    expect(answer.job.error).toMatch(/interrupted/);
    expect(answer.ledger.reversed).toBe(true);
    expect(ledger.entries(customer.id).find((e) => e.kind === "reverse")?.cause).toMatch(/interrupted/);

    // The next request does it too, and the dead job does not count as the running one.
    const two = "kit_00000000000000a2";
    await ledger.charge(customer.id, two, ledger.KIT_RUN_CREDITS, { kind: "kit", input: { mpn: "ACM1234" }, status: "running" });
    lost(two);
    const held = heldRun();
    const fresh = ((await (await post(customer.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    expect(fresh).not.toBe(two);
    expect(reversals(customer.id)).toBe(2);
    held.release();
    await finished(customer.api_key, fresh);
    expect(await ledger.balance(customer.id)).toBe(200);
  });

  it("a job running in this server is not swept", async () => {
    const held = heldRun();
    const customer = await customerWith(100);
    const id = ((await (await post(customer.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    expect(await sweepStaleKitJobs()).toEqual([]);
    held.release();
    const answer = await finished(customer.api_key, id);
    expect(answer.ledger.reversed).toBe(false);
  });
});

// ---------- 8: who gets the files ----------
describe("files are released only on a kept debit", () => {
  it("the price is the ledger's constant, 100 credits", async () => {
    expect(ledger.KIT_RUN_CREDITS).toBe(100);
    const held = heldRun();
    const poor = await customerWith(99);
    const refused = await post(poor.api_key, { mpn: "ACM1234" });
    expect(refused.status).toBe(402);
    expect(held.calls).toHaveLength(0);
  });

  it("a zero-balance key reads facts, drawing and verdict of a stored kit, not the driver or the atopile source", async () => {
    storeKit();
    const visitor = await customerWith(0);
    const response = await stored(visitor.api_key, "ACM1234");
    expect(response.status).toBe(200);
    const { kit } = (await response.json()) as { kit: Record<string, unknown> & { driver: { files: { path: string; content?: string }[] } } };
    expect(kit.files_released).toBe(false);
    expect(kit.facts).toMatchObject({ driver: { mpn: "ACM1234" } });
    expect(String(kit.svg)).toContain("<svg");
    expect(kit.driver_verdict).toMatch(/proven/);
    expect(kit).not.toHaveProperty("provenance");
    expect(kit.ato).toBeNull();
    expect(kit.driver.files.map((f) => f.path)).toEqual(FILES.map((f) => f.path));
    expect(kit.driver.files.every((f) => !f.content)).toBe(true);
    expect(JSON.stringify(kit)).not.toContain("beginTransmission");
  });

  it("returns the original provider receipt without releasing files on an unpaid stored kit", async () => {
    storeKit("ACM1234", fixtureFacts(), generator);
    const visitor = await customerWith(0);
    const response = await stored(visitor.api_key, "ACM1234");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ kit: { provenance: { generator }, files_released: false, ato: null } });
  });

  it("a proven, charged run releases the files to that customer, in the job and in the stored kit", async () => {
    storeKit();
    runner.fake = async (mpn) => fakeRun(mpn, true);
    const buyer = await customerWith(100);
    const id = ((await (await post(buyer.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    const answer = await finished(buyer.api_key, id);
    expect(answer.files_released).toBe(true);
    expect(answer.job.result!.driver.files[1].content).toContain("beginTransmission");
    expect(answer.job.result!.ato).toContain("module Example");
    const { kit } = (await (await stored(buyer.api_key, "acm1234")).json()) as { kit: { files_released: boolean; ato: string; driver: { files: { content: string }[] } } };
    expect(kit.files_released).toBe(true);
    expect(kit.ato).toContain("module");
    expect(kit.driver.files[1].content).toContain("beginTransmission");
  });

  it("a not-proven run returns the facts and the reason, and the failing draft only as an excerpt", async () => {
    storeKit();
    runner.fake = async (mpn) => fakeRun(mpn, false, "nothing acknowledged at 0x48");
    const customer = await customerWith(100);
    const id = ((await (await post(customer.api_key, { mpn: "ACM1234", mutate: "flip-strap" })).json()) as Answer).job.id;
    const answer = await finished(customer.api_key, id);
    expect(answer.ledger.reversed).toBe(true);
    expect(answer.files_released).toBe(false);
    const result = answer.job.result!;
    expect(result.facts.driver).toMatchObject({ mpn: "ACM1234" });
    expect(answer.job.verdict).toBe("not proven: nothing acknowledged at 0x48");
    const source = result.driver.files.find((f) => f.path === "DeviceX.cpp")! as { content: string; excerpt?: boolean };
    expect(source.excerpt).toBe(true);
    expect(source.content.length).toBeLessThan(700);
    expect(source.content).not.toContain("requestFrom");
    expect(result.ato!.length).toBeLessThan(700);
    // The reversed run released nothing: the stored kit is still withheld from this customer.
    const { kit } = (await (await stored(customer.api_key, "ACM1234")).json()) as { kit: { files_released: boolean } };
    expect(kit.files_released).toBe(false);
  });

  it("another customer's job is not found", async () => {
    runner.fake = async (mpn) => fakeRun(mpn, true);
    const [owner, stranger] = await Promise.all([customerWith(100), customerWith(100)]);
    const id = ((await (await post(owner.api_key, { mpn: "ACM1234" })).json()) as Answer).job.id;
    await finished(owner.api_key, id);
    expect((await poll(stranger.api_key, id)).status).toBe(404);
  });
});
