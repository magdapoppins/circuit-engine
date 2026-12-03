import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { proveDriver } from "@/lib/driver/gate";
import { verdaLlm } from "@/lib/driver/llm-verda";
import type { Spec } from "@/lib/driver/spec";
import type { CircuitFacts } from "@/lib/kit/facts";
import { memoryPrompt } from "@/lib/twodrivers/memory";
import { compareDrivers } from "@/lib/twodrivers/run";

const mpn = "ABC9876";
const url = "https://parts.example/adc.pdf";
const fetched_at = "2026-12-03T10:00:00Z";
const spec: Spec = {
  mpn, manufacturer: "Fixture Labs", datasheet_url: url, datasheet_revision: null, fetched_at, bus: "I2C",
  i2c_addresses: [0x5d], protocol: "register_pointer", register_width_bits: 8, lsb_first: false,
  supply: { min_v: 1.8, max_v: 3.6 },
  registers: [{ name: "FIXTURE_RESULT", address: 0x3e, width_bits: 8, access: "R", reset_value: 0, bit_fields: [] }],
  commands: [], timings: { power_up_ms: null, conversion_time_ms: null }, start_writes: [], crc: null, crc_known: true,
  measurements: [{ id: "voltage", quantity: "voltage", unit: "V", source: { register: 0x3e }, byte_offset: 0, n_bytes: 1,
    lsb_first: false, field_msb: 7, field_lsb: 0, signed: false,
    conversion: { linear: true, scale_numerator: 1, scale_denominator: 7, offset: 0 } }],
  worked_examples: [
    { measurement_id: "voltage", raw: 91, raw_hex: "0x5B", expected_value: 13, unit: "V", quote: "worked example 1" },
    { measurement_id: "voltage", raw: 119, raw_hex: "0x77", expected_value: 17, unit: "V", quote: "worked example 2" },
  ],
  facts: { agreed: 5, disputed: 0 }, disputed: [], source_url: url,
};
const circuit_facts: CircuitFacts = {
  mpn, source_url: url, fetched_at, package: "QFN4",
  pins: [
    { number: "1", name: "VDD", role: "supply", tie: "supply", function: "Supply" },
    { number: "2", name: "GND", role: "ground", tie: "ground", function: "Ground" },
    { number: "3", name: "SDA", role: "i2c_sda", tie: "external", function: "Data" },
    { number: "4", name: "SCL", role: "i2c_scl", tie: "external", function: "Clock" },
  ],
  supply: [{ pin: "VDD", min_v: 1.8, max_v: 3.6, abs_max_v: 4 }], pullups_required: true, pullup_ohm: 4700,
  address_pins: [], address_table: [{ address: 0x5d, straps: {}, variant: null }],
  decoupling: [{ pin: "VDD", farad: 1e-7 }], agreed: 4, disputed: [],
};
const files = (address: string) => Object.entries({
  "DeviceX.h": `#pragma once
#include <Arduino.h>
#include <Wire.h>
class DeviceX {
  TwoWire *wire;
  uint8_t address;
 public:
  bool begin(TwoWire &w = Wire, uint8_t addr = ${address});
  bool read_voltage(float &value);
};`,
  "DeviceX.cpp": `#include "DeviceX.h"
bool DeviceX::begin(TwoWire &w, uint8_t addr) {
  wire = &w; address = addr;
  wire->beginTransmission(address);
  return wire->endTransmission() == 0;
}
bool DeviceX::read_voltage(float &value) {
  wire->beginTransmission(address);
  wire->write((uint8_t)0x3E);
  if (wire->endTransmission() || wire->requestFrom(address, (uint8_t)1) != 1) return false;
  value = wire->read() / 7.0f;
  return true;
}`,
  "examples/Basic/Basic.ino": `#include <DeviceX.h>
DeviceX sensor;
static bool ready;
void setup() { Wire.begin(); ready = sensor.begin(); }
void loop() { float value; if (ready && sensor.read_voltage(value)) Serial.println(value); }`,
  "README.md": "Fixture driver.",
}).map(([path, content]) => `=== FILE: ${path} ===\n${content}\n=== END FILE ===`).join("\n");

let temp: string | undefined;
afterEach(() => {
  vi.unstubAllEnvs();
  if (temp) rmSync(temp, { recursive: true, force: true });
  temp = undefined;
});

it("exposes only the named part and a part-independent interface to A", () => {
  const prompt = memoryPrompt(mpn);
  expect(prompt.replace(mpn, "DIFFERENT8")).toBe(memoryPrompt("DIFFERENT8"));
  expect(prompt).toContain("commit to your best guesses in executable code");
  expect(prompt).toContain("read_<id>(float &value)");
  expect(prompt).toContain("=== FILE: DeviceX.h ===");
  expect(prompt).not.toMatch(/0x[0-9a-f]|https?:|spec json|worked example|voltage|FIXTURE_RESULT|Fixture Labs/i);
  expect(() => memoryPrompt("ABC\ninjected instructions")).toThrow(/single part number/);
});

it("does not fall back to a live model without an explicit command", async () => {
  vi.stubEnv("DRIVER_LLM_CMD", undefined);
  await expect(compareDrivers(mpn)).rejects.toThrow(/DRIVER_LLM_CMD explicitly/);
});

it("does not start a repair after the provider exhausts transport retries", async () => {
  temp = mkdtempSync(join(tmpdir(), "provider-retry-test-"));
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, {
    status: 503, headers: { "Retry-After": "0" },
  }));
  const generate = verdaLlm({ env: { VERDA_INFERENCE_API_KEY: "test-key" }, fetcher });
  const result = await proveDriver(spec, generate, temp);

  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(result.repair_rounds).toBe(0);
  expect(result.decision).toMatchObject({ proven: false, failed_step: "generate" });
  expect(result.decision.reason).toContain("Verda Inference returned HTTP 503");
});

it.skipIf(spawnSync("g++", ["--version"]).status !== 0)("uses the real kit boundary, fixed inputs and two independent drivers", async () => {
  temp = mkdtempSync(join(tmpdir(), "twodrivers-test-"));
  const fixture = join(temp, "base.json");
  const original = JSON.stringify({ spec, circuit_facts, driver_evidence: { compiled: false }, ato_cache: { text: "not used" } });
  writeFileSync(fixture, original);
  vi.stubEnv("HOST_CXX", "g++");
  vi.stubEnv("PIO_CMD", "true"); // stand in for the ESP32 toolchain; host code really builds and runs
  vi.stubEnv("ATO_CMD", join(temp, "uninstalled-ato")); // do not run the solver
  vi.stubEnv("DRIVER_LLM_CMD", undefined);
  const generate = vi.fn<(prompt: string) => Promise<string>>()
    .mockResolvedValueOnce(files("0x5E")) // A commits to the wrong address
    .mockRejectedValueOnce(new Error("fake-private-provider-diagnostic")) // B uses the production retry loop
    .mockResolvedValueOnce(files("0x5D"));
  const result = await compareDrivers(mpn, { kitDir: temp, outRoot: join(temp, "result"), generate });

  expect(generate).toHaveBeenCalledTimes(3);
  expect(generate.mock.calls[0][0]).toBe(memoryPrompt(mpn));
  for (const [prompt] of generate.mock.calls.slice(1)) {
    expect(prompt).toContain("\nSPEC:\n");
    expect(prompt).toContain('"raw_word": "0x5B"');
    expect(prompt).not.toContain(mpn);
  }
  expect(result.A.generation.calls).toBe(1);
  expect(result.B.generation).toMatchObject({ calls: 2, repairRounds: 1, promptNamesPart: false });
  expect(result.A.compile).toMatchObject({ driver: { pass: true }, circuit: { skipped: true } });
  expect(result.A.firstContact).toMatchObject({ pass: false, tried: ["0x5E"], transactions: [{ ack: false }] });
  expect(result.A.examples).toMatchObject({ pass: false, passed: 0, total: 2 });
  expect(result.A.verdict).toMatch(/^not proven: first contact failed:/);
  expect(result.B.firstContact).toMatchObject({ pass: true, tried: ["0x5D"], ended: "setup() and two loop() passes ran" });
  expect(result.B.examples).toMatchObject({ pass: true, passed: 2, total: 2 });
  expect(result.B.verdict).toMatch(/^proven against the datasheet in simulation/);
  expect(result.shared.keenableUsd).toBe(0);

  const aFile = (name: string) => readFileSync(join(result.A.outDir, name), "utf8");
  const bFile = (name: string) => readFileSync(join(result.B.outDir, name), "utf8");
  expect(result.A.outDir).not.toBe(result.B.outDir);
  expect(aFile("circuit.json")).toBe(bFile("circuit.json"));
  expect(aFile("circuit.ato")).toBe(bFile("circuit.ato"));
  expect(aFile("evidence.json")).toContain(result.A.verdict);
  expect(bFile("evidence.json")).toContain(result.B.verdict);
  for (const arm of [result.A, result.B]) {
    const base = JSON.parse(readFileSync(join(dirname(arm.outDir), "base.json"), "utf8"));
    expect(base.spec).toEqual(spec);
    expect(base.circuit_facts).toEqual(circuit_facts);
  }
  expect(readFileSync(fixture, "utf8")).toBe(original);
  expect(readFileSync(join(result.outDir, "comparison.json"), "utf8")).not.toContain("fake-private-provider-diagnostic");
}, 20_000);
