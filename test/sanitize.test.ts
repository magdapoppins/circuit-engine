import { expect, test } from "vitest";
import type { Spec } from "../src/lib/driver/spec";
import { plantSignedShift, sanitizeDriver } from "../src/lib/kit/sanitize";

const spec: Spec = {
  mpn: "TEST-SENSOR", manufacturer: null, datasheet_url: "", datasheet_revision: null, fetched_at: "",
  bus: "I2C", i2c_addresses: [0x49], protocol: "register_pointer", register_width_bits: 16,
  lsb_first: false, supply: { min_v: null, max_v: null }, registers: [], commands: [],
  timings: { power_up_ms: null, conversion_time_ms: null }, start_writes: [], crc: null, crc_known: true,
  measurements: [], worked_examples: [], facts: { agreed: 0, disputed: 0 }, disputed: [], source_url: "",
};

const header = { path: "DeviceX.h", content: "class DeviceX { public: bool begin(); };\n" };
const files = (body: string) => [
  header,
  { path: "DeviceX.cpp", content: `#include "DeviceX.h"\n#include <cstdlib>\nbool DeviceX::begin() {\n${body}\n}\n` },
  // The host gate does not build the example sketch or use arbitrary driver-supplied files.
  { path: "examples/Basic/Basic.ino", content: "#error not a host gate input" },
  { path: "test_main.cpp", content: "#error not the host gate harness" },
];

const nativeTimeout = 30_000;

test("no sanitizer report is clean even though the no-device behavior check fails", async () => {
  expect(await sanitizeDriver(spec, files("return true;"))).toEqual({ status: "clean" });
}, nativeTimeout);

test("plantSignedShift changes only the in-memory source and reports its UBSan location", async () => {
  const original = files("return false;");
  const changed = plantSignedShift(original);
  expect(original).toEqual(files("return false;"));
  expect([changed[0], ...changed.slice(2)]).toEqual([original[0], ...original.slice(2)]);
  const line = changed[1].content.split("\n").findIndex((text) => text.includes(" << 1")) + 1;
  expect(line).toBeGreaterThan(0);
  expect(await sanitizeDriver(spec, changed)).toMatchObject({
    status: "finding", sanitizer: "ubsan", diagnostic: expect.stringContaining("shift"), file: "DeviceX.cpp", line,
  });
}, nativeTimeout);

test("the normal measurement vectors run at the caller's adjusted I2C address", async () => {
  const adjusted: Spec = {
    ...spec,
    registers: [{ name: "data", address: 0, width_bits: 16, access: "R", reset_value: 0, bit_fields: [] }],
    measurements: [{
      id: "temperature", quantity: "temperature", unit: "C", source: { register: 0 }, byte_offset: 0,
      n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 0, signed: true,
      conversion: { linear: true, scale_numerator: 1, scale_denominator: 1, offset: 0 },
    }],
    worked_examples: [{ measurement_id: "temperature", raw: 1, raw_hex: "0x0001", expected_value: 1, unit: "C", quote: "" }],
  };
  const driver = [
    { path: "DeviceX.h", content: "class DeviceX { public: bool begin(); bool read_temperature(float&); };" },
    { path: "DeviceX.cpp", content: `#include "DeviceX.h"
#include <Wire.h>
bool DeviceX::begin() {
  Wire.beginTransmission(0x49);
  return Wire.endTransmission() == 0;
}
bool DeviceX::read_temperature(float&) {
  volatile int negative = -1;
  return (negative << 1) != 0;
}` },
  ];
  expect(await sanitizeDriver(adjusted, driver)).toMatchObject({
    status: "finding", sanitizer: "ubsan", diagnostic: expect.stringContaining("shift"), file: "DeviceX.cpp", line: 9,
  });
}, nativeTimeout);

test("ASan reports the fault stack's driver location", async () => {
  const driver = files("void *volatile pointer = std::malloc(8);\nstd::free(pointer);\nstd::free(pointer);\nreturn false;");
  expect(await sanitizeDriver(spec, driver)).toMatchObject({
    status: "finding", sanitizer: "asan", diagnostic: expect.stringContaining("double-free"), file: "DeviceX.cpp", line: 6,
  });
}, nativeTimeout);

test("a compiler failure is a build error", async () => {
  expect(await sanitizeDriver(spec, files("#error invalid driver"))).toMatchObject({
    status: "error", phase: "build", log: expect.stringContaining("invalid driver"),
  });
}, nativeTimeout);

test("exiting without completing the normal host run is a run error, even with code zero", async () => {
  expect(await sanitizeDriver(spec, files("std::exit(0);"))).toMatchObject({
    status: "error", phase: "run", reason: "normal host vectors did not complete",
  });
}, nativeTimeout);
