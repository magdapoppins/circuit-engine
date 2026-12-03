import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { decide, feedbackFor, hostTest, type BuildResult, type HostResult } from "@/lib/driver/gate";
import { buildPrompt, leaksPartName, parseFiles, scrubber } from "@/lib/driver/generate";
import { rankCandidate } from "@/lib/driver/extract";
import { tolerance } from "@/lib/driver/model";
import { agree, buildSpec, exampleFacts, identityFacts, mapFacts, measurementFacts, operationFacts, parseBytes, parseHex, unitScale, type Spec } from "@/lib/driver/spec";

// A made-up 16-bit temperature sensor: register 0x00, 0.0078125 C per LSB, config register 0x01.
const identity = { manufacturer: "Acme Sensors", bus: "I2C", i2c_addresses_hex: ["0x48", "0x49"], register_width_bits: 16, multi_byte_lsb_first: false, supply_min_v: 1.8, supply_max_v: 5.5 };
const map = {
  registers: [
    { name: "TEMP", address_hex: "0x00", width_bits: 16, access: "R", reset_value_hex: "0x8000", bit_fields: [{ name: "T", msb: 15, lsb: 0, description: "result" }] },
    { name: "CONFIG", address_hex: "0x01", width_bits: 16, access: "RW", reset_value_hex: "0x0220", bit_fields: [] },
  ],
  commands: [],
};
const operation = { power_up_ms: 2, conversion_time_ms: 15.5, start_writes: [{ register_address_hex: "0x01", mask_hex: "0x0C00", value_hex: "0x0C00", purpose: "start one-shot" }], crc: { present: false, polynomial_hex: "", init_hex: "", xor_out_hex: "" } };
const measurement = { quantity: "Temperature", unit: "°C", register_address_hex: "0x00", command_code_hex: "", byte_offset: 0, n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 0, signed: true, linear: true, scale_numerator: 0.0078125, scale_denominator: 1, offset: 0, formula: "T = raw * 7.8125 m°C" };
const example = (raw_hex: string, expected_value: number, unit = "°C") => ({ quantity: "temperature", unit, register_address_hex: "0x00", command_code_hex: "", raw_hex, expected_value, quote: "table 7-1" });

function fixtureSpec(): Spec {
  const runs = [
    [identityFacts(identity), identityFacts(identity)],
    [mapFacts(map), mapFacts(map)],
    [operationFacts(operation), operationFacts(operation)],
    [measurementFacts({ measurements: [measurement] }), measurementFacts({ measurements: [measurement] })],
    [exampleFacts({ worked_examples: [example("0x0C80", 25), example("0xF380", -25), example("0x0001", 0.0078125)] }), exampleFacts({ worked_examples: [example("0C80h", 25, "vC"), example("0xF380", -25), example("0x0001", 0.0078125)] })],
  ].map(agree);
  const agreement = { agreed: new Map(runs.flatMap((r) => [...r.agreed])), disputed: runs.flatMap((r) => r.disputed) };
  return buildSpec({ mpn: "ACM1234", datasheet_url: "https://acme.example/acm1234.pdf", fetched_at: "2026-12-03T10:00:00Z" }, agreement);
}

describe("datasheet candidates", () => {
  it("never reads a forum or knowledge-base post as the datasheet", () => {
    expect(rankCandidate("TLE493D-P3I8", { url: "https://community.infineon.com/t5/Knowledge-Base-Articles/XENSIV-TLx-493D-x2B6-I2C-Interface/ta-p/696897" })).toBeLessThan(0);
    expect(rankCandidate("TLE493D-P3I8", { url: "https://download.mikroe.com/documents/datasheets/TLE493D-P3I8_datasheet.pdf" })).toBeGreaterThan(0);
  });
});

describe("spec agreement", () => {
  it("parses hex the way datasheets write it", () => {
    expect(parseHex("0x48")).toBe(0x48);
    expect(parseHex("48h")).toBe(0x48);
    expect(parseHex("0b1001000")).toBe(0x48);
    expect(parseHex("n/a")).toBeNull();
    expect(parseBytes("0x24 0x00")).toEqual([0x24, 0x00]);
    expect(parseBytes("FD")).toEqual([0xfd]);
  });

  it("keeps a fact only when two runs give the same value", () => {
    const a = operationFacts({ ...operation, conversion_time_ms: 15.5 });
    const b = operationFacts({ ...operation, conversion_time_ms: 16 });
    const two = agree([a, b]);
    expect(two.agreed.has("power_up_ms")).toBe(true);
    expect(two.agreed.has("conversion_time_ms")).toBe(false);
    expect(two.disputed).toEqual([{ key: "conversion_time_ms", seen: ["15.5", "16"] }]);
    // A third run settles it only by matching one of the first two.
    const three = agree([a, b, operationFacts({ ...operation, conversion_time_ms: 15.5 })]);
    expect(three.agreed.get("conversion_time_ms")).toBe(15.5);
    expect(agree([a, b, operationFacts({ ...operation, conversion_time_ms: 17 })]).agreed.has("conversion_time_ms")).toBe(false);
  });

  it("a fact reported by one run only is disputed", () => {
    const { agreed, disputed } = agree([mapFacts(map), mapFacts({ registers: [map.registers[0]], commands: [] })]);
    expect(agreed.has("reg:0x00")).toBe(true);
    expect(agreed.has("reg:0x01")).toBe(false);
    expect(disputed.map((d) => d.key)).toContain("reg:0x01");
  });

  it("treats an 8-bit address and a different scale as disagreement", () => {
    const shifted = identityFacts({ ...identity, i2c_addresses_hex: ["0x90"] });
    expect(agree([identityFacts(identity), shifted]).agreed.has("addr:0x48")).toBe(false);
    const other = measurementFacts({ measurements: [{ ...measurement, scale_numerator: 0.0625 }] });
    expect(agree([measurementFacts({ measurements: [measurement] }), other]).agreed.size).toBe(0);
  });

  it("builds the spec from agreed facts and attaches the examples", () => {
    const spec = fixtureSpec();
    expect(spec.i2c_addresses).toEqual([0x48, 0x49]);
    expect(spec.registers.map((r) => r.address)).toEqual([0x00, 0x01]);
    expect(spec.start_writes).toEqual([{ register: 0x01, mask: 0x0c00, value: 0x0c00, purpose: "start one-shot" }]);
    expect(spec.measurements[0]).toMatchObject({ id: "temperature", n_bytes: 2, signed: true });
    expect(spec.worked_examples.map((e) => [e.raw_hex, e.expected_value])).toEqual([["0x0001", 0.0078125], ["0x0C80", 25], ["0xF380", -25]]);
    expect(spec.facts.disputed).toBe(0);
  });
  it("keeps numeric command examples but never turns a CRC example into a measurement vector", () => {
    const source = { register_address_hex: "", command_code_hex: "0xFD" };
    const commandMap = mapFacts({ commands: [{ name: "Measure", code_hex: "0xFD", response_bytes: 6, max_duration_ms: 8.3 }] });
    const measurements = measurementFacts({ measurements: [
      { ...measurement, ...source },
      { ...measurement, ...source, quantity: "relative_humidity", unit: "%RH", byte_offset: 3 },
    ] });
    const checksum = { ...source, quantity: "checksum", command_code_hex: "", raw_hex: "0xBEEF", expected_value: 0.92, unit: "", quote: "Examples CRC(0xBEEF) = 0x92" };
    const mislabeled = { ...checksum, ...source, quantity: "temperature" };
    const labeled = { ...checksum, ...source, quantity: "CRC-8 output", quote: "checksum table" };
    const genuine = { ...example("0x0C80", 25), ...source, quote: "Raw temperature 0x0C80 = 25 °C; verify its CRC before decoding." };
    const run = (worked_examples: Record<string, unknown>[]) => new Map([
      ...commandMap, ...measurements, ...exampleFacts({ worked_examples }),
    ]);
    const build = (...runs: ReturnType<typeof run>[]) => buildSpec({ mpn: "TEST", datasheet_url: "", fetched_at: "" }, agree(runs));
    const crcOnly = run([checksum, mislabeled, labeled]);
    for (const spec of [build(crcOnly, run([]), run([])), build(crcOnly, crcOnly)]) {
      expect(spec.protocol).toBe("command");
      expect(spec.commands).toMatchObject([{ code: [0xfd], response_bytes: 6 }]);
      expect(spec.measurements.map((m) => m.byte_offset)).toEqual([0, 3]);
      expect(spec.worked_examples).toEqual([]);
      expect(spec.disputed.filter(({ key }) => key.startsWith("ex:"))).toEqual([]);
    }
    const withGenuine = run([checksum, mislabeled, labeled, genuine]);
    expect(build(withGenuine, withGenuine).worked_examples).toMatchObject([
      { measurement_id: "temperature", raw_hex: "0x0C80", expected_value: 25, unit: "°C" },
    ]);
  });
});

describe("example units", () => {
  it("votes on the conversion output unit before normalizing the example", () => {
    const volts = { ...measurement, quantity: "shunt_voltage", unit: "V", scale_numerator: 0.00001 };
    const mv = { quantity: "shunt_voltage", unit: "mV", register_address_hex: "0x00", command_code_hex: "", raw_hex: "0x07D0", expected_value: 20, quote: "" };
    const agreement = agree(["mV", "V", "V"].map((unit) => measurementFacts({ measurements: [{ ...volts, unit }] })));
    for (const [key, value] of agree([exampleFacts({ worked_examples: [mv] }), exampleFacts({ worked_examples: [mv] })]).agreed) agreement.agreed.set(key, value);
    const spec = buildSpec({ mpn: "ACM1234", datasheet_url: "https://x.example/x.pdf", fetched_at: "2026-12-03T10:00:00Z" }, agreement);
    expect(spec.measurements).toMatchObject([{ id: "shunt_voltage", unit: "V", conversion: { scale_numerator: 1e-5 } }]);
    expect(spec.worked_examples).toMatchObject([{ measurement_id: "shunt_voltage", raw_hex: "0x07D0", expected_value: 0.02, unit: "V" }]);
    const prompt = buildPrompt(spec);
    expect(prompt).toContain("// shunt_voltage in V");
    expect(prompt).toContain('"scale_numerator": 0.00001');
    expect(prompt).toContain('"expected_value": 0.02');
    expect(prompt).not.toContain('"unit": "mV"');
    expect(unitScale("µT")).toEqual([1e-6, "t"]);
    expect(unitScale("°C")).toEqual([1, "c"]);
  });
});

describe("generator prompt", () => {
  it("never names the part or its maker", () => {
    const spec = fixtureSpec();
    spec.registers[0].name = "ACM1234_TEMP";
    spec.measurements[0].conversion = { linear: false, formula: "see the Acme ACM123x family guide" };
    const prompt = buildPrompt(spec, { files: [{ path: "DeviceX.h", content: "// ACM-1234 driver" }], feedback: "out/ACM1234/work/host/DeviceX.cpp:3: error" });
    expect(leaksPartName(prompt, spec.mpn)).toBe(false);
    expect(prompt).not.toMatch(/acme|acm123/i);
    expect(prompt).toContain("DEVICE_X");
    expect(prompt).not.toContain("https://");
    expect(scrubber({ mpn: "SHT40", manufacturer: "Sensirion AG" })("SHT4x / SHT41-AD1B by Sensirion")).toBe("DEVICE_X / DEVICE_X by DEVICE_X");
  });

  it("reads the files out of the model's answer", () => {
    const files = parseFiles("=== FILE: DeviceX.h ===\n#pragma once\n=== END FILE ===\n=== FILE: ../evil ===\nx\n=== END FILE ===\n");
    expect(files).toEqual([{ path: "DeviceX.h", content: "#pragma once\n" }]);
  });
});

const okBuild: BuildResult = { ok: true, log: "", seconds: 6 };
const exampleResult = (raw: string, expected: number, value: number | null) => ({
  index: 0, measurement: "temperature", raw, began: true, read_ok: value !== null, value, expected, tolerance: 0.125, pass: value !== null && Math.abs(value - expected) <= 0.125,
});
const hostWith = (examples: ReturnType<typeof exampleResult>[], over: Partial<HostResult> = {}): HostResult => ({
  built: true, completed: true, examples, checks: [{ name: "no_device", pass: true, detail: "" }], log: "", seconds: 1, ...over,
});

describe("gate decision", () => {
  const spec = fixtureSpec();
  const date = "2026-12-03";

  it("proven needs the build, the host test and two datasheet examples", () => {
    const decision = decide({ spec, filesOk: true, build: okBuild, host: hostWith([exampleResult("0x0C80", 25, 25), exampleResult("0xF380", -25, -25)]), date });
    expect(decision.proven).toBe(true);
    expect(decision.verdict).toBe("proven against datasheet https://acme.example/acm1234.pdf in simulation, 2026-12-03");
  });

  it("names the step that failed", () => {
    const two = [exampleResult("0x0C80", 25, 25), exampleResult("0xF380", -25, -25)];
    const step = (build: BuildResult | null, host: HostResult | null, filesOk = true) => decide({ spec, filesOk, build, host, date });
    expect(decide({ spec: null, filesOk: false, build: null, host: null, date }).failed_step).toBe("extract");
    expect(step(null, null, false).failed_step).toBe("generate");
    expect(step({ ...okBuild, ok: false }, hostWith(two)).failed_step).toBe("compile");
    expect(step(okBuild, hostWith([], { built: false })).failed_step).toBe("host_build");
    expect(step(okBuild, hostWith(two, { completed: false })).failed_step).toBe("host_test");
    expect(step(okBuild, hostWith([exampleResult("0x0C80", 25, 25), exampleResult("0xF380", -25, 486)])).failed_step).toBe("host_test");
    expect(step(okBuild, hostWith(two, { checks: [{ name: "no_device", pass: false, detail: "begin() returned true" }] })).failed_step).toBe("host_test");
  });

  it("puts the oracle's output unit and likely prefix mistake in both verdict and repair prompt", () => {
    const voltageSpec = { ...spec, measurements: [...spec.measurements, { ...spec.measurements[0], id: "shunt_voltage", quantity: "shunt_voltage", unit: "V" }] };
    const oracleHost = (expected: string, got: string, notes = "") => hostWith([], { checks: [{
      name: "oracle_1", pass: false, detail: `shunt_voltage raw 0x1: wanted ${expected} ± 2.5e-06, got ${got}${notes}`,
    }] });
    const host = oracleHost("1e-05", "0.00999999978");
    const detail = "shunt_voltage raw 0x1: wanted 1e-05 V ± 2.5e-06, got 0.00999999978; 1000x high: appears to return mV, but the datasheet value is in V";
    const decision = decide({ spec: voltageSpec, filesOk: true, build: okBuild, host, date });
    expect(decision).toMatchObject({ proven: false, failed_step: "host_test" });
    expect(decision.reason).toContain(detail);
    const feedback = feedbackFor(okBuild, host, voltageSpec);
    expect(buildPrompt(voltageSpec, { files: [], feedback })).toContain(detail);
    expect(feedbackFor(okBuild, host)).toContain(host.checks[0].detail);
    for (const invalid of [oracleHost("1e-05", "nan"), oracleHost("1e-05", "0"), oracleHost("0", "0.00999999978"),
      oracleHost("1e-05", "0.0008"), oracleHost("1e-05", "-0.01"), oracleHost("1e-05", "0.01", " (read failed)")]) {
      const fallback = feedbackFor(okBuild, invalid, voltageSpec);
      expect(fallback).toContain("shunt_voltage raw 0x1: wanted");
      expect(fallback).not.toContain("appears to return");
    }
  });

  it("compiling is not proof: too few examples means not proven", () => {
    const one = decide({ spec, filesOk: true, build: okBuild, host: hostWith([exampleResult("0x0C80", 25, 25)]), date });
    expect(one).toMatchObject({ proven: false, failed_step: "examples" });
    const same = decide({ spec, filesOk: true, build: okBuild, host: hostWith([exampleResult("0x0C80", 25, 25), exampleResult("0x0C80", 25, 25)]), date });
    expect(same.proven).toBe(false);
    const zeros = decide({ spec, filesOk: true, build: okBuild, host: hostWith([exampleResult("0x0000", 0, 0), exampleResult("0x0000", 0, 0)]), date });
    expect(zeros.proven).toBe(false);
    expect(one.verdict).not.toMatch(/silicon|hardware/);
  });

  it("tolerance follows the printed precision", () => {
    expect(tolerance(25)).toBeCloseTo(0.125);
    expect(tolerance(0.0078125)).toBeLessThan(0.0001);
    expect(tolerance(-256)).toBeCloseTo(1.28);
  });
});

// The device model itself, with a small hand-written driver for the fixture spec (needs g++, about 1 s each).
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
const source = (options: { wait: boolean; scale: string; start: boolean }) => `#include "DeviceX.h"
bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  _wire = &wire; _address = address;
  _wire->beginTransmission(_address);
  return _wire->endTransmission() == 0;
}
bool DeviceX::read_temperature(float &value) {
  ${options.start ? "_wire->beginTransmission(_address); _wire->write((uint8_t)0x01); _wire->write((uint8_t)0x0E); _wire->write((uint8_t)0x20); if (_wire->endTransmission() != 0) return false;" : ""}
  ${options.wait ? "delay(17);" : ""}
  _wire->beginTransmission(_address); _wire->write((uint8_t)0x00);
  if (_wire->endTransmission() != 0) return false;
  if (_wire->requestFrom(_address, (uint8_t)2) != 2) return false;
  uint16_t raw = (uint16_t)(_wire->read() << 8); raw |= (uint16_t)_wire->read();
  value = (int16_t)raw * ${options.scale};
  return true;
}
`;

let hasCompiler = true;
try {
  execFileSync("g++", ["--version"], { stdio: "ignore" });
} catch {
  hasCompiler = false;
}

describe.skipIf(!hasCompiler)("device model generated from the spec", () => {
  const spec = fixtureSpec();
  const runWith = (options: { wait: boolean; scale: string; start: boolean }) =>
    hostTest(mkdtempSync(join(tmpdir(), "driver-test-")), spec, [{ path: "DeviceX.h", content: HEADER }, { path: "DeviceX.cpp", content: source(options) }]);

  it("passes a correct driver on every datasheet example", async () => {
    const host = await runWith({ wait: true, scale: "0.0078125f", start: true });
    expect(host.completed).toBe(true);
    expect(host.examples.map((e) => e.pass)).toEqual([true, true, true]);
    expect(decide({ spec, filesOk: true, build: okBuild, host, date: "2026-12-03" }).proven).toBe(true);
  }, 30_000);

  it("catches a wrong scale factor", async () => {
    const host = await runWith({ wait: true, scale: "0.0625f", start: true });
    expect(host.examples.some((e) => !e.pass)).toBe(true);
    expect(decide({ spec, filesOk: true, build: okBuild, host, date: "2026-12-03" })).toMatchObject({ proven: false, failed_step: "host_test" });
  }, 30_000);

  it("catches a read before the conversion time has passed", async () => {
    const host = await runWith({ wait: false, scale: "0.0078125f", start: true });
    expect(host.examples.every((e) => !e.pass)).toBe(true);
    expect(feedbackFor(okBuild, host)).toMatch(/a conversion takes 15.50 ms/);
  }, 30_000);

  it("catches a driver that never starts the measurement", async () => {
    const host = await runWith({ wait: true, scale: "0.0078125f", start: false });
    expect(host.examples.every((e) => !e.pass)).toBe(true);
    expect(feedbackFor(okBuild, host)).toMatch(/required start write to register 0x01/);
  }, 30_000);
});
