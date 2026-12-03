import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "vitest";
import { hostTestFiles } from "../src/lib/driver/model";
import type { MeasurementSpec, RegisterSpec, Spec } from "../src/lib/driver/spec";

// Synthetic transport fixtures only. Raw words below are test inputs, not datasheet examples.
const register = (address: number, reset_value: number | null): RegisterSpec => ({
  address, name: `REG_${address}`, width_bits: 8, access: "RW", reset_value, bit_fields: [],
});
const measurement = (source: MeasurementSpec["source"], n_bytes: number, byte_offset = 0): MeasurementSpec => ({
  id: "sample", quantity: "sample", unit: "units", source, n_bytes, byte_offset,
  lsb_first: false, signed: false, field_msb: n_bytes * 8 - 1, field_lsb: 0,
  conversion: { linear: true, scale_numerator: 1, scale_denominator: 1, offset: 0 },
});
const fixture: Spec = {
  mpn: "TRANSPORT-FIXTURE", manufacturer: null, datasheet_url: "", datasheet_revision: null,
  fetched_at: "", bus: "I2C", i2c_addresses: [0x23], protocol: "register_pointer", register_width_bits: 8,
  lsb_first: false, supply: { min_v: null, max_v: null }, crc: null, crc_known: true,
  timings: { power_up_ms: null, conversion_time_ms: 5 }, start_writes: [], commands: [], registers: [],
  measurements: [], worked_examples: [], facts: { agreed: 0, disputed: 0 }, disputed: [], source_url: "",
};

function runModel(spec: Spec, body: string) {
  const dir = mkdtempSync(join(tmpdir(), "firstack-transport-"));
  try {
    for (const f of hostTestFiles(spec, { sketchOnly: true }).files) writeFileSync(join(dir, f.path), f.content);
    writeFileSync(join(dir, "DeviceX.h"), "");
    writeFileSync(join(dir, "test.cpp"), `
#define main unused_harness
#include "test_main.cpp"
#undef main
#include <cassert>
int write(std::initializer_list<uint8_t> bytes) {
  Wire.beginTransmission(0x23);
  for (auto byte : bytes) Wire.write(byte);
  return Wire.endTransmission(false);
}
int read(int count) { return Wire.requestFrom(0x23, count, true); }
int main() {
  Model m; build_model(m); Wire.devices[0x23] = &m;
  ${body}
}
`);
    const binary = join(dir, "transport");
    execFileSync(process.env.HOST_CXX || "g++", ["-std=c++17", "-I", dir, join(dir, "test.cpp"), "-o", binary], { timeout: 15_000 });
    execFileSync(binary, [], { cwd: dir, timeout: 5_000 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const direct = {
  ...fixture, mpn: "BH1750", protocol: "command" as const,
  // Rev.D command table. These shape/timing facts do not supply a raw light reading.
  commands: [
    { name: "Power Down", code: [0], response_bytes: 0, max_duration_ms: 0 },
    { name: "Continuous H resolution", code: [0x10], response_bytes: 2, max_duration_ms: 180 },
    { name: "One-time H resolution", code: [0x20], response_bytes: 2, max_duration_ms: 180 },
    { name: "One-time H resolution mode 2", code: [0x21], response_bytes: 2, max_duration_ms: 180 },
    { name: "One-time L resolution", code: [0x23], response_bytes: 2, max_duration_ms: 24 },
  ],
  measurements: [measurement({ command: [] }, 2)],
};

test("direct command read needs the correct mode, documented wait, full word and raw data", () => {
  runModel(direct, `
    m.load();
    assert(write({}) == 0 && read(2) == 0);                // probe isn't an opcode
    assert(write({0x24}) != 0 && read(2) == 0);             // unknown opcode
    assert(write({0x20}) == 0);
    delay(180);
    assert(read(2) == 0 && m.measurement_reads == 0);       // ACK with no supplied sample
    m.meas[0].raw = 0x1234;
    assert(write({0x20}) == 0);
    delay(179);
    assert(read(2) == 0 && m.measurement_reads == 0);
    delay(1);
    assert(read(1) == 1 && Wire.read() == 0x12 && m.measurement_reads == 0);
    assert(write({0x20}) == 0); delay(180);
    assert(read(2) == 2 && Wire.read() == 0x12 && Wire.read() == 0x34);
    assert(read(2) == 0 && m.measurement_reads == 1);       // one shot consumed
    assert(write({0x21}) == 0); delay(180);
    assert(read(2) == 0 && m.measurement_reads == 1);       // different scale is not bound implicitly
    assert(write({0x23}) == 0); delay(24);
    assert(read(2) == 2 && m.measurement_reads == 2);       // shorter documented low-res wait
    m.meas[0].raw = 0;
    assert(write({0x10}) == 0); delay(180);
    assert(read(2) == 2 && Wire.read() == 0 && Wire.read() == 0);  // explicit zero is valid
    assert(read(2) == 2 && m.measurement_reads == 4);       // continuous mode retains the sample
    assert(write({0}) == 0 && read(2) == 0);
  `);
});

test("command frames never substitute a sample for another opcode or unknown response bytes", () => {
  runModel({ ...fixture, protocol: "command", commands: [
    { name: "Sample", code: [1], response_bytes: 3, max_duration_ms: 1 },
    { name: "Status", code: [2], response_bytes: 2, max_duration_ms: 0 },
  ], measurements: [measurement({ command: [1] }, 2)] }, `
    m.meas[0].raw = 123; m.load();
    assert(write({2}) == 0 && read(2) == 0);
    assert(write({1}) == 0); delay(1);
    assert(read(3) == 0 && Wire.available() == 0 && m.measurement_reads == 0);
    assert(read(2) == 2 && Wire.read() == 0 && Wire.read() == 123 && m.measurement_reads == 1);
  `);
});

test("a six-byte command and CRC layout need both raw words for a complete read", () => {
  runModel({ ...fixture, protocol: "command", crc: { polynomial: 0x31, init: 0xff, xor_out: 0 }, commands: [
    { name: "Measure", code: [0xfd], response_bytes: 6, max_duration_ms: 9 },
  ], measurements: [measurement({ command: [0xfd] }, 2), { ...measurement({ command: [0xfd] }, 2, 3), id: "second" }] }, `
    m.load();
    assert(m.notes[0].find("no raw measurement vector is attached") != std::string::npos);
    assert(m.notes[0].find("command layout and CRC") != std::string::npos);
    assert(write({0xfd}) == 0); delay(9);
    assert(read(6) == 0 && Wire.available() == 0 && m.measurement_reads == 0);
    m.meas[0].raw = 0x1234; m.load();
    assert(read(6) == 0 && Wire.available() == 0 && m.measurement_reads == 0);
    m.meas[1].raw = 0xabcd; m.load();
    assert(read(6) == 6);
    for (int byte : {0x12, 0x34, 0x37, 0xab, 0xcd, 0x6f}) assert(Wire.read() == byte);
    assert(m.measurement_reads == 2);
  `);
});

const oneShot: Spec = {
  ...fixture, start_writes: [{ register: 1, mask: 3, value: 1, purpose: "start one shot" }],
  registers: [register(2, 0), register(4, 0xaa), register(5, 0xbb), register(6, null), register(10, null)],
  measurements: [measurement({ register: 4 }, 3, 2)],
};

test("register burst counts only a complete seeded word after the latest valid start write", () => {
  runModel(oneShot, `
    m.meas[0].raw = 0x123456; m.load();
    assert(write({1}) == 0 && read(1) == 0);             // start fact names the write, not reset value
    assert(write({6}) == 0 && read(3) == 0);             // no trigger
    assert(write({1, 2}) == 0 && write({6}) == 0 && read(3) == 0); // wrong mode bits
    assert(write({1, 1, 0x55, 0x66}) != 0);             // invalid burst cannot apply partial setup
    delay(5);
    assert(write({6}) == 0 && read(3) == 0);
    assert(write({1, 1}) == 0 && write({6}) == 0 && read(3) == 0);
    delay(5);
    assert(write({2, 0x99}) == 0);                      // unrelated write does not restart conversion
    assert(write({6}) == 0 && read(2) == 2 && m.measurement_reads == 0);
    assert(write({4}) == 0 && read(6) == 0 && m.measurement_reads == 0); // crosses unknown 0x09
    assert(write({4}) == 0 && read(5) == 5 && m.measurement_reads == 1);
    uint8_t bytes[5]; assert(Wire.readBytes(bytes, 5) == 5);
    assert(bytes[0] == 0xaa && bytes[1] == 0xbb && bytes[2] == 0x12 && bytes[3] == 0x34 && bytes[4] == 0x56);
    assert(write({1, 1}) == 0 && write({6}) == 0 && read(3) == 0); // re-trigger starts a new wait
    delay(5);
    assert(write({6}) == 0 && read(3) == 3 && m.measurement_reads == 2);
    m.meas[0].raw.reset(); m.load();
    assert(write({6}) == 0 && read(3) == 0 && m.measurement_reads == 2);
    m.meas[0].raw = 0; m.load();
    assert(write({6}) == 0 && read(3) == 3 && Wire.read() == 0 && m.measurement_reads == 3);
    assert(write({10}) == 0 && read(1) == 0);            // no known reset or write
  `);
});

test("a trigger with no agreed conversion wait cannot produce measurement evidence", () => {
  runModel({ ...oneShot, timings: { power_up_ms: null, conversion_time_ms: null } }, `
    m.meas[0].raw = 0x123456; m.load();
    assert(write({1, 1}) == 0);
    delay(1000);
    assert(write({6}) == 0 && read(3) == 0 && m.measurement_reads == 0);
  `);
});
