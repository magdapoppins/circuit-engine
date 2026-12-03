import { expect, test } from "vitest";
import { decoderCases, runExhaustive } from "../scripts/exhaustive";
import type { Spec } from "../src/lib/driver/spec";

const spec: Spec = {
  mpn: "TEST", manufacturer: null, datasheet_url: "", datasheet_revision: null, fetched_at: "", source_url: "",
  bus: "I2C", i2c_addresses: [0x48], protocol: "register_pointer", register_width_bits: 16,
  lsb_first: false, supply: { min_v: null, max_v: null }, registers: [], commands: [], timings: { power_up_ms: null, conversion_time_ms: null },
  start_writes: [], crc: null, crc_known: true, worked_examples: [], facts: { agreed: 1, disputed: 0 }, disputed: [],
  measurements: [{
    id: "temperature", quantity: "temperature", unit: "C", source: { register: 0 }, byte_offset: 0,
    n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 4, signed: true,
    conversion: { linear: true, scale_numerator: 1, scale_denominator: 16, offset: 2 },
  }],
};

const source = `#include "DeviceX.h"
bool DeviceX::read_temperature(float &value) {
  Wire.beginTransmission(0x48);
  Wire.write(0);
  if (Wire.endTransmission() || Wire.requestFrom(0x48, 2) != 2) return false;
  int high = Wire.read();
  int low = Wire.read();
  int raw = 256 * high + low;
  int field = (raw - (raw >= 32768 ? 65536 : 0)) >> 4;
  value = field * 0.0625f + 2.0f;
  return true;
}`;
const files = (content: string) => [
  { path: "DeviceX.h", content: `#include <Wire.h>
class DeviceX { public: bool begin() { return true; } bool read_temperature(float &value); };` },
  { path: "DeviceX.cpp", content },
];

test("enumerates two-byte linear measurements only, using the original measurement slot", () => {
  const [temperature] = spec.measurements;
  const nonlinear = { ...temperature, conversion: { linear: false as const, formula: "field ^ 2" } };
  const narrower = { ...temperature, n_bytes: 1, field_msb: 7 };
  expect(decoderCases({ ...spec, measurements: [nonlinear, narrower, temperature] })).toEqual([
    { id: "temperature", slot: 2, divisor: 16, modulus: 4096, signed: true, scale: 0.0625, offset: 2 },
  ]);
});

test("checks the generated native decoder through 0xFFFF, including unused low bits", () => {
  expect(runExhaustive(spec, files(source))).toMatchObject({ pass: true, lines: ["temperature: 65,536 / 65,536 agree"] });
  const bad = source.replace("return true;", "if (raw == 65535) value += 1; return true;");
  expect(runExhaustive(spec, files(bad))).toMatchObject({
    pass: false, lines: ["temperature: first failing word 0xFFFF (expected 1.9375, got 2.9375)"],
  });
}, 30_000);
