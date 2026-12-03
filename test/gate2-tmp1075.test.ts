import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { decide, hostTest } from "../src/lib/driver/gate";
import type { Spec } from "../src/lib/driver/spec";

// The engineer’s TMP1075 source and the 14 raw words used by the original gate.
const spec: Spec = {"mpn":"TMP1075","manufacturer":"Texas Instruments","datasheet_url":"https://ti.com/lit/ds/symlink/tmp1075.pdf","datasheet_revision":"SBOS854F – MARCH 2018 – REVISED JUNE 2024","fetched_at":"2026-12-03T09:11:06.038Z","bus":"I2C","i2c_addresses":[72],"protocol":"register_pointer","register_width_bits":16,"lsb_first":false,"supply":{"min_v":1.62,"max_v":5.5},"registers":[{"name":"Temperature Register","address":0,"width_bits":16,"access":"R","reset_value":0,"bit_fields":[]},{"name":"Configuration Register","address":1,"width_bits":16,"access":"R/W","reset_value":255,"bit_fields":[]},{"name":"Low Limit Register","address":2,"width_bits":16,"access":"R/W","reset_value":19200,"bit_fields":[]},{"name":"High Limit Register","address":3,"width_bits":16,"access":"R/W","reset_value":20480,"bit_fields":[]},{"name":"Device ID Register","address":15,"width_bits":16,"access":"R","reset_value":29952,"bit_fields":[]}],"commands":[],"timings":{"power_up_ms":0.3,"conversion_time_ms":27.5},"start_writes":[],"crc":null,"crc_known":true,"measurements":[{"quantity":"temperature","unit":"C","source":{"register":0},"byte_offset":0,"n_bytes":2,"lsb_first":false,"field_msb":15,"field_lsb":4,"signed":true,"conversion":{"linear":true,"scale_numerator":0.0625,"scale_denominator":1,"offset":0},"id":"temperature"}],"worked_examples":[{"measurement_id":"temperature","raw":0,"raw_hex":"0x0000","expected_value":0,"unit":"C","quote":""},{"measurement_id":"temperature","raw":16,"raw_hex":"0x0010","expected_value":0.0625,"unit":"C","quote":""},{"measurement_id":"temperature","raw":64,"raw_hex":"0x0040","expected_value":0.25,"unit":"C","quote":""},{"measurement_id":"temperature","raw":6400,"raw_hex":"0x1900","expected_value":25,"unit":"C","quote":""},{"measurement_id":"temperature","raw":12800,"raw_hex":"0x3200","expected_value":50,"unit":"C","quote":""},{"measurement_id":"temperature","raw":19200,"raw_hex":"0x4B00","expected_value":75,"unit":"C","quote":""},{"measurement_id":"temperature","raw":20480,"raw_hex":"0x5000","expected_value":80,"unit":"C","quote":""},{"measurement_id":"temperature","raw":25600,"raw_hex":"0x6400","expected_value":100,"unit":"C","quote":""},{"measurement_id":"temperature","raw":32752,"raw_hex":"0x7FF0","expected_value":127.9375,"unit":"C","quote":""},{"measurement_id":"temperature","raw":32768,"raw_hex":"0x8000","expected_value":-128,"unit":"C","quote":""},{"measurement_id":"temperature","raw":52736,"raw_hex":"0xCE00","expected_value":-50,"unit":"C","quote":""},{"measurement_id":"temperature","raw":59136,"raw_hex":"0xE700","expected_value":-25,"unit":"C","quote":""},{"measurement_id":"temperature","raw":65472,"raw_hex":"0xFFC0","expected_value":-0.25,"unit":"C","quote":""},{"measurement_id":"temperature","raw":65520,"raw_hex":"0xFFF0","expected_value":-0.0625,"unit":"C","quote":""}],"facts":{"agreed":75,"disputed":0},"disputed":[],"source_url":"https://ti.com/lit/ds/symlink/tmp1075.pdf"};
const files = [{"path":"DeviceX.h","content":"#ifndef DEVICE_X_H\n#define DEVICE_X_H\n\n#include <Arduino.h>\n#include <Wire.h>\n\nclass DeviceX {\npublic:\n    DeviceX();\n\n    // The sketch must call wire.begin() before this.\n    bool begin(TwoWire &wire = Wire, uint8_t address = 0x48);\n\n    // Temperature in degrees Celsius.\n    bool read_temperature(float &value);\n\nprivate:\n    bool readRegister16(uint8_t reg, uint16_t &value);\n\n    TwoWire *_wire;\n    uint8_t _address;\n};\n\n#endif\n"},{"path":"DeviceX.cpp","content":"#include \"DeviceX.h\"\n\nnamespace {\n\nconst uint8_t REG_TEMPERATURE = 0x00;\n\n// Timings from the spec, rounded up to whole milliseconds plus 1 ms.\nconst uint32_t POWER_UP_DELAY_MS = 2;     // power_up_ms = 0.3\nconst uint32_t CONVERSION_DELAY_MS = 29;  // conversion_time_ms = 27.5\n\n}  // namespace\n\nDeviceX::DeviceX() : _wire(nullptr), _address(0x48) {}\n\nbool DeviceX::begin(TwoWire &wire, uint8_t address) {\n    _wire = nullptr;\n\n    delay(POWER_UP_DELAY_MS);\n\n    wire.beginTransmission(address);\n    if (wire.endTransmission() != 0) {\n        return false;\n    }\n\n    // The spec lists no start_writes. The reset configuration is left unchanged.\n    _wire = &wire;\n    _address = address;\n\n    // Allow a first conversion to complete in case the device was just powered.\n    delay(CONVERSION_DELAY_MS);\n    return true;\n}\n\nbool DeviceX::read_temperature(float &value) {\n    uint16_t word = 0;\n    if (!readRegister16(REG_TEMPERATURE, word)) {\n        return false;\n    }\n\n    // Field is bits 15..4, two's complement (12 bits).\n    int16_t field = static_cast<int16_t>((word >> 4) & 0x0FFF);\n    if (field & 0x0800) {\n        field = static_cast<int16_t>(field - 0x1000);\n    }\n\n    value = static_cast<float>(field) * 0.0625f / 1.0f + 0.0f;\n    return true;\n}\n\nbool DeviceX::readRegister16(uint8_t reg, uint16_t &value) {\n    if (_wire == nullptr) {\n        return false;\n    }\n\n    _wire->beginTransmission(_address);\n    if (_wire->write(reg) != 1) {\n        _wire->endTransmission();\n        return false;\n    }\n    if (_wire->endTransmission() != 0) {\n        return false;\n    }\n\n    const uint8_t count = 2;\n    if (_wire->requestFrom(_address, count) != count) {\n        return false;\n    }\n    if (_wire->available() < count) {\n        return false;\n    }\n\n    const int msb = _wire->read();\n    const int lsb = _wire->read();\n    if (msb < 0 || lsb < 0) {\n        return false;\n    }\n\n    value = static_cast<uint16_t>((static_cast<uint16_t>(msb) << 8) | static_cast<uint16_t>(lsb));\n    return true;\n}\n"}];

const identityCode = "uint16_t id = 0; if (!readRegister16(0x0F, id) || id != 0x7500) return false;";
const withIdentity = files.map(f => f.path === "DeviceX.cpp" ? { ...f, content: f.content.replace("_address = address;", `_address = address; ${identityCode}`) } : f);

const variants = {
  scale: ["0.0625f", "0.0627f"],
  delays: [/delay\((?:POWER_UP|CONVERSION)_DELAY_MS\);/g, ""],
  shutdown: ["_wire = &wire;", "wire.beginTransmission(address); wire.write(1); wire.write(1); wire.write(255); wire.endTransmission(); _wire = &wire;"],
  limits: ["_wire = &wire;", "for (int reg = 2; reg <= 3; ++reg) { wire.beginTransmission(address); wire.write(reg); wire.write(0); wire.write(0); wire.endTransmission(); } _wire = &wire;"],
  overfit: ["value = static_cast<float>(field)", `switch (word) { ${spec.worked_examples.map(e => `case ${e.raw}:`).join(" ")} break; default: value = word / 256.0f + 1000.0f; return true; } value = static_cast<float>(field)`],
} as const;

for (const [fault, [needle, replacement]] of Object.entries(variants)) {
  test(`TMP1075 rejects ${fault} although the 14 printed examples used to pass`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "gate2-tmp1075-"));
    try {
      const changed = withIdentity.map(f => f.path === "DeviceX.cpp" ? { ...f, content: f.content.replace(needle, replacement) } : f);
      expect(changed).not.toEqual(withIdentity);
      const host = await hostTest(dir, spec, changed);
      expect(host.built).toBe(true);
      const decision = decide({ spec, filesOk: true, build: { ok: true, log: "", seconds: 0 }, host, date: "2026-12-03" });
      expect(decision.proven).toBe(false);
      expect(host.checks.find(c => c.name === "device_id")?.pass).toBe(true);
      const check = fault === "limits" ? "begin_preserves_configuration" : "oracle_0";
      expect(host.checks.find(c => c.name === check)?.pass).toBe(false);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 15_000);
}

test("correct TMP1075 decodes and validates the die ID; an ACK-only begin does not", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate2-id-"));
  try {
    const present = await hostTest(join(dir, "with-id"), spec, withIdentity);
    expect(present.examples).toHaveLength(14);
    expect(present.checks.find(c => c.name === "oracle_0")?.detail).toMatch(/^[2-9]\d{2} independent raw-word vectors decoded correctly$/);
    expect(decide({ spec, filesOk: true, build: { ok: true, log: "", seconds: 0 }, host: present, date: "2026-12-03" }).proven).toBe(true);
    const ignored = await hostTest(join(dir, "probe-only"), spec, files);
    expect(ignored.checks.find(c => c.name === "device_id")?.pass).toBe(false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

test("TMP118 conversion timing is unproven with a typical-only datasheet value", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gate2-tmp118-"));
  try {
    const variant = { ...spec, mpn: "TMP118" };
    const host = await hostTest(dir, variant, withIdentity);
    expect(decide({ spec: variant, filesOk: true, build: { ok: true, log: "", seconds: 0 }, host, date: "2026-12-03" }).reason).toContain("not proven: only a typical value is given for conversion (11.1 ms)");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, 15_000);
