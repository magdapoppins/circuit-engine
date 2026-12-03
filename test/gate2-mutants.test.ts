import { describe, expect, it } from "vitest";
import type { LibraryFile } from "../src/lib/driver/generate";
import type { MeasurementSpec, Spec } from "../src/lib/driver/spec";
import { plantDriverFaults } from "../src/lib/kit/mutants";

const temperature: MeasurementSpec = {
  id: "temperature", quantity: "temperature", unit: "C", source: { register: 0 },
  byte_offset: 0, n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 4, signed: true,
  conversion: { linear: true, scale_numerator: 1, scale_denominator: 16, offset: 0 },
};
const spec: Spec = {
  mpn: "fixture", manufacturer: null, datasheet_url: "", datasheet_revision: null, fetched_at: "",
  bus: "I2C", i2c_addresses: [0x48], protocol: "register_pointer", register_width_bits: 16,
  lsb_first: false, supply: { min_v: null, max_v: null },
  registers: [{
    name: "Configuration Register", address: 1, width_bits: 16, access: "R/W", reset_value: 0x60,
    bit_fields: [{ name: "SD", msb: 8, lsb: 8, description: "1 = shutdown" }],
  }],
  commands: [], timings: { power_up_ms: 0.3, conversion_time_ms: 27.5 }, start_writes: [],
  crc: null, crc_known: true, measurements: [temperature], worked_examples: [],
  facts: { agreed: 0, disputed: 0 }, disputed: [], source_url: "",
};
const header = "bool begin(TwoWire &wire = Wire, uint8_t address = 0x48);\n";
const registerSource = `
const uint32_t POWER_UP_DELAY_MS = 2;
const uint32_t CONVERSION_DELAY_MS = 29;
const uint16_t TEMP_SIGN_BIT = 0x0800;
const int32_t TEMP_RANGE = 0x1000;
const float TEMP_SCALE = 0.0625f;
DeviceX::DeviceX() : _wire(nullptr), _address(0x48) {}
bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  delay(POWER_UP_DELAY_MS);
  wire.beginTransmission(address);
  if (wire.endTransmission() != 0) { return false; }
  _wire = &wire;
  _address = address;
  delay(CONVERSION_DELAY_MS);
  return true;
}
bool DeviceX::read_temperature(float &value) {
  // value = static_cast<float>(unused) * TEMP_SCALE;
  uint16_t word = 0;
  if (!readRegister16(0, word)) { return false; }
  const uint16_t bits = (word >> 4) & 0x0FFF;
  int32_t field = bits;
  if (bits & TEMP_SIGN_BIT) {
    field -= TEMP_RANGE;
  }
  value = static_cast<float>(field) * TEMP_SCALE;
  return true;
}
bool DeviceX::readRegister16(uint8_t reg, uint16_t &word) {
  _wire->beginTransmission(_address);
  if (_wire->write(reg) != 1) { return false; }
  if (_wire->endTransmission() != 0) { return false; }
  if (_wire->requestFrom(_address, 2) != 2) { return false; }
  const int msb = _wire->read();
  const int lsb = _wire->read();
  word = static_cast<uint16_t>((static_cast<uint16_t>(msb) << 8) | static_cast<uint16_t>(lsb));
  return true;
}
`;
const commandSource = `
const uint8_t CMD_MEAS = 0xFD;
const unsigned long MEASURE_DELAY_MS = 11;
const uint8_t CRC_POLYNOMIAL = 0x31;
const uint8_t CRC_INIT = 0xFF;
bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  _wire = &wire;
  _address = address;
  _wire->beginTransmission(_address);
  return _wire->endTransmission() == 0;
}
bool DeviceX::read_temperature(float &value) {
  uint16_t raw = 0;
  if (!measure(0, raw)) { return false; }
  value = static_cast<float>(raw) * 175.0f / 65535.0f - 45.0f;
  return true;
}
bool DeviceX::read_relative_humidity(float &value) {
  uint16_t raw = 0;
  if (!measure(3, raw)) { return false; }
  value = static_cast<float>(raw) * 125.0f / 65535.0f - 6.0f;
  return true;
}
bool DeviceX::measure(uint8_t byteOffset, uint16_t &raw) {
  _wire->beginTransmission(_address);
  if (_wire->write(CMD_MEAS) != 1) { return false; }
  if (_wire->endTransmission() != 0) { return false; }
  delay(MEASURE_DELAY_MS);
  if (_wire->requestFrom(_address, 6) != 6) { return false; }
  uint8_t data[6];
  for (int i = 0; i < 6; ++i) { data[i] = _wire->read(); }
  if (crc8(data[byteOffset], data[byteOffset + 1]) != data[byteOffset + 2]) { return false; }
  raw = static_cast<uint16_t>((static_cast<uint16_t>(data[byteOffset]) << 8) | data[byteOffset + 1]);
  return true;
}
uint8_t DeviceX::crc8(uint8_t msb, uint8_t lsb) {
  uint8_t crc = CRC_INIT;
  uint8_t bytes[] = {msb, lsb};
  for (const uint8_t byte : bytes) {
    crc ^= byte;
    for (int i = 0; i < 8; ++i) {
      if (crc & 0x80) { crc = static_cast<uint8_t>((crc << 1) ^ CRC_POLYNOMIAL); }
      else { crc = static_cast<uint8_t>(crc << 1); }
    }
  }
  return crc;
}
`;
const command: Spec = {
  ...spec, protocol: "command", registers: [],
  commands: [{ name: "measure", code: [0xfd], response_bytes: 6, max_duration_ms: 10 }],
  crc: { polynomial: 0x31, init: 0xff, xor_out: 0 },
  timings: { power_up_ms: null, conversion_time_ms: null },
  measurements: [{
    ...temperature, signed: false, field_lsb: 0, source: { command: [0xfd] },
    conversion: { linear: true, scale_numerator: 175, scale_denominator: 65535, offset: -45 },
  }, {
    ...temperature, id: "relative_humidity", signed: false, field_lsb: 0, byte_offset: 3,
    source: { command: [0xfd] }, conversion: { linear: true, scale_numerator: 125, scale_denominator: 65535, offset: -6 },
  }],
};
const files = (content: string): LibraryFile[] => [
  { path: "DeviceX.h", content: header }, { path: "DeviceX.cpp", content },
  { path: "README.md", content: `Example only: ${header}` },
];
const run = (s: Spec, input: LibraryFile[]) => plantDriverFaults(s, input);
const mutant = (s: Spec, source: string, fault: string) => {
  const input = files(source);
  const result = run(s, input);
  const found = result.planted.find((entry) => entry.fault === fault);
  expect(found, JSON.stringify(result.unplanted)).toBeDefined();
  return found!.files;
};

describe("plantDriverFaults", () => {
  it.each([1.003, 1.01, 2])("scales only the first supported slope by %s, leaving -45 at raw=0", (factor) => {
    const slope = "static_cast<float>(raw) * 175.0f / 65535.0f";
    expect(mutant(command, commandSource, `scale-x${factor}`)).toEqual(files(commandSource.replace(
      slope, `(${slope}) * ${factor === 2 ? "2.0" : factor}f`,
    )));
  });

  it.each([
    ["remove-sign-extension", "if (bits & TEMP_SIGN_BIT) {\n    field -= TEMP_RANGE;\n  }", "(void)0;"],
    ["swap-byte-order", "(static_cast<uint16_t>(msb) << 8) | static_cast<uint16_t>(lsb)",
      "(static_cast<uint16_t>(lsb) << 8) | static_cast<uint16_t>(msb)"],
    ["register-pointer-plus-one", "_wire->write(reg)", "_wire->write(static_cast<uint8_t>(reg + 1))"],
    ["remove-required-wait", "delay(CONVERSION_DELAY_MS);", "(void)0;"],
  ])("plants %s without changing another site", (fault, before, after) => {
    expect(mutant(spec, registerSource, fault)).toEqual(files(registerSource.replace(before, after)));
  });

  it("changes the begin default, not the unused constructor value or docs", () => {
    const expected = files(registerSource);
    expected[0].content = header.replace("0x48", "0x49");
    expect(mutant(spec, registerSource, "default-address-plus-one")).toEqual(expected);
  });

  it.each([["begin-shutdown", "0x01", "0x60"], ["begin-zero-config-or-limits", "0x00", "0x00"]])(
    "plants %s after the ACK as one additional 16-bit write", (fault, high, low) => {
      const output = mutant(spec, registerSource, fault);
      expect(output[0]).toEqual(files(registerSource)[0]);
      expect(output[2]).toEqual(files(registerSource)[2]);
      const injected = output[1].content.match(/  wire\.beginTransmission\(address\);\n  const bool kitFaultWrote[^]*?wire\.endTransmission\(\)[^\n]*\n/)?.[0];
      expect(injected).toBeDefined();
      expect(injected).toContain(`wire.write(0x01)`);
      expect(injected).toContain(`wire.write(${high}) == 1 && wire.write(${low}) == 1`);
      expect(output[1].content.replace(injected!, "")).toBe(registerSource);
    },
  );

  it.each([
    ["wrong-crc-polynomial", "^ CRC_POLYNOMIAL", "^ 0x30"],
    ["wrong-crc-init", "crc = CRC_INIT", "crc = 0xFE"],
    ["remove-required-wait", "delay(MEASURE_DELAY_MS);", "(void)0;"],
    ["swap-byte-order", "(static_cast<uint16_t>(data[byteOffset]) << 8) | data[byteOffset + 1]",
      "(static_cast<uint16_t>(data[byteOffset + 1]) << 8) | data[byteOffset]"],
  ])("plants %s on a CRC-protected command driver, independently", (fault, before, after) => {
    expect(mutant(command, commandSource, fault)).toEqual(files(commandSource.replace(before, after)));
  });

  it("guards the duration of one command rather than removing all waits in a shared helper", () => {
    const source = commandSource.replace("const uint8_t CMD_MEAS = 0xFD;", `const uint8_t CMD_MEAS = 0xFD;
const uint8_t CMD_READ = 0xE0;
const uint16_t READ_MS = 1;
const uint16_t MEASURE_MS = 10;
bool DeviceX::sendCommand(uint8_t code, uint16_t maxDurationMs) {
  _wire->beginTransmission(_address);
  _wire->write(code);
  if (_wire->endTransmission() != 0) { return false; }
  delay(maxDurationMs + 1);
  return true;
}`).replace(/  _wire->beginTransmission\(_address\);\n  if \(_wire->write\(CMD_MEAS\)[^]*?delay\(MEASURE_DELAY_MS\);/,
      "  if (!sendCommand(CMD_MEAS, MEASURE_MS)) { return false; }\n  if (!sendCommand(CMD_READ, READ_MS)) { return false; }");
    const s = { ...command, commands: [...command.commands, { name: "read", code: [0xe0], response_bytes: 6, max_duration_ms: 1 }] };
    expect(mutant(s, source, "remove-required-wait")).toEqual(files(source.replace(
      "delay(maxDurationMs + 1);", "if (code != CMD_MEAS) { delay(maxDurationMs + 1); }",
    )));
  });

  it("reports non-applicability and keeps every input file and mutant isolated", () => {
    const input = files(commandSource);
    input.forEach(Object.freeze);
    Object.freeze(input);
    const result = run(command, input);
    expect(result.unplanted.map(({ fault }) => fault)).toEqual(expect.arrayContaining([
      "remove-sign-extension", "register-pointer-plus-one", "begin-shutdown", "begin-zero-config-or-limits",
    ]));
    expect(result.unplanted.every(({ reason }) => reason.length > 0)).toBe(true);
    const faults = [...result.planted, ...result.unplanted].map(({ fault }) => fault);
    expect(new Set(faults).size).toBe(12);
    expect(faults).toHaveLength(12);
    expect(result.planted.every((entry) => entry.files.filter((file, i) => file.content !== input[i].content).length === 1)).toBe(true);
    result.planted[0].files[2].content = "changed by caller";
    expect(result.planted[1].files[2]).toEqual(input[2]);
    expect(input).toEqual(files(commandSource));
  });

  it("does not plant decoys in comments, dead address defaults, zero slopes, zero writes or zero waits", () => {
    const s: Spec = {
      ...spec, registers: [{ ...spec.registers[0], reset_value: 0x100 }],
      start_writes: [{ register: 1, mask: 0xffff, value: 0, purpose: "initialize" }],
      measurements: [{ ...temperature, conversion: { linear: true, scale_numerator: 0, scale_denominator: 1, offset: 0 } }],
    };
    const source = `/* ${registerSource} */\n` + `
DeviceX::DeviceX() : _wire(nullptr), _address(0x48) {}
bool DeviceX::begin(TwoWire &wire, uint8_t address) {
  delay(0);
  wire.beginTransmission(0x48);
  return wire.endTransmission() == 0;
}
bool DeviceX::read_temperature(float &value) { value = 0; return true; }
`;
    const result = run(s, files(source));
    expect(result.planted).toEqual([]);
    expect(result.unplanted).toHaveLength(12);
    expect(result.unplanted.every(({ reason }) => reason.trim().length > 0)).toBe(true);
  });
});
