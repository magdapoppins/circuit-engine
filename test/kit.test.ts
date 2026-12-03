import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { agree, buildSpec, exampleFacts, identityFacts, mapFacts, measurementFacts, operationFacts, type Spec } from "@/lib/driver/spec";
import { busFromCircuit, firmwareUse, NOWHERE, specOnBus, type Firmware } from "@/lib/kit/bus";
import { checkCircuit, pullupRange } from "@/lib/kit/checks";
import { buildCircuit, selectedRow, toAto, toSvg, withNets, type Circuit } from "@/lib/kit/circuit";
import { buildFacts, busFacts, decouplingFacts, parseValue, pinFacts, type CircuitFacts, type Level } from "@/lib/kit/facts";
import { runKit } from "@/lib/kit/kit";
import { applyMutation, BREAKS, changeDriverAddress } from "@/lib/kit/mutate";

// What two readings of a TMP117-like datasheet return: 6 pins, one address pin with four levels.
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

function fixtureFacts(): CircuitFacts {
  return buildFacts(meta, [twice(pinFacts(pinsRaw)), twice(busFacts(busRaw)), twice(decouplingFacts(capRaw))]);
}

// The driver side: the fixture of test/driver.test.ts (16-bit temperature register, 0.0078125 C per LSB).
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

const firmware: Firmware = { sda_gpio: 21, scl_gpio: 22, pins_from: "test", address: 0x48, address_from: "test" };
const strapped = (level: Level): Circuit => {
  const circuit = buildCircuit(fixtureSpec(), fixtureFacts());
  const pin = circuit.part.pins.find((p) => p.name === "ADD0")!;
  pin.net = { GND: "GND", SUPPLY: "3V3", SDA: "SDA", SCL: "SCL", OPEN: null }[level];
  return withNets(circuit);
};

describe("circuit facts", () => {
  it("reads values the way datasheets print them", () => {
    expect(parseValue("0.1 µF")).toBeCloseTo(1e-7);
    expect(parseValue("100nF")).toBeCloseTo(1e-7);
    expect(parseValue("4.7 kΩ")).toBe(4700);
    expect(parseValue("0.01\u0395F")).toBeCloseTo(1e-8); // a micro sign mangled by the PDF's font
    expect(parseValue("see text")).toBeNull();
  });

  it("keeps what two readings agree on and maps pin names across passes", () => {
    const facts = fixtureFacts();
    expect(facts.pins.map((p) => [p.number, p.name, p.role])).toEqual([["1", "SCL", "i2c_scl"], ["2", "GND", "ground"], ["3", "ALERT", "other"], ["4", "ADD0", "address"], ["5", "V+", "supply"], ["6", "SDA", "i2c_sda"]]);
    expect(facts.address_table.map((r) => [r.address, r.straps.ADD0])).toEqual([[0x48, "GND"], [0x49, "SUPPLY"], [0x4a, "SDA"], [0x4b, "SCL"]]);
    expect(facts.decoupling).toEqual([{ pin: "V+", farad: 1e-7 }]); // "V +" in the capacitor pass is the pin table's "V+"
    expect(facts.supply).toEqual([{ pin: "V+", min_v: 1.8, max_v: 3.6, abs_max_v: 4 }]);
    expect(facts.disputed).toEqual([]);
  });

  it("a strap the readings disagree on is disputed, not guessed", () => {
    const other = { ...busRaw, i2c_address_table: [row("0x48", "GND"), row("0x49", "SDA")] };
    const facts = buildFacts(meta, [twice(pinFacts(pinsRaw)), [busFacts(busRaw), busFacts(other)], twice(decouplingFacts(capRaw))]);
    expect(facts.address_table.map((r) => r.address)).toEqual([0x48]);
    expect(facts.disputed.map((d) => d.key)).toContain("addr:0x49");
  });

  it("a pin only one of three readings reports is agreed absent", () => {
    const withPad = { ...pinsRaw, pins: [...pinsRaw.pins, { number: "7", name: "PAD", role: "thermal_pad", function: "pad", tie_when_minimal: "ground" }] };
    const facts = buildFacts(meta, [[pinFacts(pinsRaw), pinFacts(withPad), pinFacts(pinsRaw)], twice(busFacts(busRaw)), twice(decouplingFacts(capRaw))]);
    expect(facts.pins).toHaveLength(6);
    expect(facts.disputed.filter((d) => d.key.startsWith("pin"))).toEqual([]);
  });
});

describe("circuit from the datasheet facts", () => {
  const circuit = buildCircuit(fixtureSpec(), fixtureFacts());

  it("is the typical application circuit, every element with its source", () => {
    expect(circuit.part.pins.map((p) => [p.name, p.net])).toEqual([["SCL", "SCL"], ["GND", "GND"], ["ALERT", null], ["ADD0", "GND"], ["V+", "3V3"], ["SDA", "SDA"]]);
    expect(circuit.passives.map((p) => [p.ref, p.purpose, p.value, p.a, p.b])).toEqual([["C1", "decoupling", 1e-7, "3V3", "GND"], ["R1", "pullup", 5000, "3V3", "SDA"], ["R2", "pullup", 5000, "3V3", "SCL"]]);
    expect(circuit.mcu).toMatchObject({ sda: { gpio: 21 }, scl: { gpio: 22 }, rail: { voltage: 3.3 } });
    expect(circuit.straps).toEqual([{ pin: "ADD0", level: "GND", source_url: meta.source_url }]);
    for (const element of [...circuit.part.pins, ...circuit.passives, circuit.mcu]) expect(element.source_url).toMatch(/^https:\/\//);
    expect(circuit.nets.find((n) => n.name === "SDA")!.members).toEqual(["ESP32.GPIO21 (SDA)", "U1.6 (SDA)", "R1"]);
  });

  it("passes every datasheet-consistency check", () => {
    expect(checkCircuit(circuit).filter((c) => !c.pass)).toEqual([]);
  });

  it("renders atopile text and a drawing", () => {
    const ato = toAto(circuit);
    expect(ato).toContain("signal VP ~ pin 5");
    expect(ato).toContain("power.lv ~ ic.ADD0");
    expect(ato).toContain("r1.resistance = 5kohm +/- 5%");
    expect(ato).toContain("assert power.voltage within 1.8V to 3.6V");
    const svg = toSvg(circuit);
    expect(svg).toContain("GPIO21 SDA");
    expect(svg).toContain("0x48");
    expect(toSvg(applyMutation("no-pullups", circuit, []).circuit)).toContain("no pull-up resistors");
  });

  it("allows pull-ups from about 1 kOhm to 11.8 kOhm on a 3.3 V bus", () => {
    expect(pullupRange(3.3)).toMatchObject({ min_ohm: 967, max_ohm: 11802 });
  });
});

describe("bus configured from the circuit", () => {
  const spec = fixtureSpec();

  it("the device answers at the address the straps select, for all four strap levels", () => {
    const seen = (["GND", "SUPPLY", "SDA", "SCL"] as Level[]).map((level) => busFromCircuit(strapped(level), spec, firmware));
    expect(seen.map((bus) => bus.address)).toEqual([0x48, 0x49, 0x4a, 0x4b]);
    expect(seen.every((bus) => bus.device_answers && !bus.faults.length)).toBe(true);
    expect(specOnBus(spec, seen[1]).i2c_addresses).toEqual([0x49]);
  });

  it("reports missing SDA/SCL evidence instead of treating an empty pin table as a miswire", () => {
    // The stored SHT31 seed's catalog page produced three empty pin lists, even though Wire uses GPIO21/22.
    const noPins = pinFacts({ pins: [] });
    const facts = buildFacts({ ...meta, mpn: "SHT31" }, [[noPins, noPins, noPins]]);
    const spec = { ...fixtureSpec(), mpn: "SHT31" };
    const circuit = buildCircuit(spec, facts);
    const checks = checkCircuit(circuit);
    expect(checks.find((check) => check.name === "pin table complete and agreed")).toMatchObject({ pass: false, detail: expect.stringContaining("no pin table was agreed") });
    expect(checks.filter((check) => check.name.includes(" reaches "))).toEqual([
      expect.objectContaining({ name: expect.stringContaining("GPIO21"), pass: false, detail: "cannot judge: no agreed pin for SDA" }),
      expect.objectContaining({ name: expect.stringContaining("GPIO22"), pass: false, detail: "cannot judge: no agreed pin for SCL" }),
    ]);
    expect(busFromCircuit(circuit, spec, firmware).device_answers).toBe(false);
  });

  it("keeps bus behavior when the SDA and SCL nets are renamed", () => {
    const circuit = strapped("SDA");
    const originalChecks = checkCircuit(circuit).map(({ name, pass }) => ({ name, pass }));
    const rename = (net: string) => net === "SDA" ? "sensor_data" : net === "SCL" ? "sensor_clock" : net;
    circuit.mcu.sda.net = rename(circuit.mcu.sda.net);
    circuit.mcu.scl.net = rename(circuit.mcu.scl.net);
    for (const pin of circuit.part.pins) {
      if (pin.net !== null) pin.net = rename(pin.net);
    }
    for (const passive of circuit.passives) {
      passive.a = rename(passive.a);
      passive.b = rename(passive.b);
    }
    const renamed = withNets(circuit);

    expect(renamed.nets.filter((net) => net.kind === "bus").map((net) => net.name).sort()).toEqual(["sensor_clock", "sensor_data"]);
    expect(renamed.straps).toEqual([{ pin: "ADD0", level: "SDA", source_url: meta.source_url }]);
    const ato = toAto(renamed);
    expect(ato).toContain("i2c.sda.line ~ ic.SDA");
    expect(ato).toContain("i2c.scl.line ~ ic.SCL");
    expect(ato).toContain("i2c.sda.line ~ ic.ADD0");
    expect(ato).toContain("power.hv ~> r1 ~> i2c.sda.line");
    expect(ato).toContain("power.hv ~> r2 ~> i2c.scl.line");
    expect(ato).not.toContain("= new Electrical");
    expect(checkCircuit(renamed).map(({ name, pass }) => ({ name, pass }))).toEqual(originalChecks);
    expect(busFromCircuit(renamed, spec, { ...firmware, address: 0x4a })).toMatchObject({ device_answers: true, address: 0x4a, faults: [] });
  });

  it("fails the bus-short check when distinct nets share an MCU GPIO", () => {
    const circuit = buildCircuit(spec, fixtureFacts());
    expect(circuit.mcu.sda.net).not.toBe(circuit.mcu.scl.net);
    circuit.mcu.scl.gpio = circuit.mcu.sda.gpio;
    expect(checkCircuit(withNets(circuit)).find((check) => check.name === "bus lines are not shorted to a rail or to each other")).toMatchObject({ pass: false });
  });

  it("a floating address pin the table does not list gives no address", () => {
    const circuit = strapped("OPEN");
    const bus = busFromCircuit(circuit, spec, firmware);
    expect(bus).toMatchObject({ device_answers: false, address: null });
    expect(bus.faults[0]).toMatchObject({ code: "strap" });
    expect(specOnBus(spec, bus).i2c_addresses).toEqual([NOWHERE]);
    expect(checkCircuit(circuit).find((c) => c.name.startsWith("address straps"))!.pass).toBe(false);
  });

  it("NACKs everything when the firmware opens the bus on other pins", () => {
    const circuit = strapped("GND");
    expect(busFromCircuit(circuit, spec, { ...firmware, sda_gpio: 22, scl_gpio: 21 }).faults[0].message).toMatch(/SDA=GPIO22, SCL=GPIO21.*crossed/);
    expect(busFromCircuit(circuit, spec, { ...firmware, sda_gpio: null }).device_answers).toBe(false);
  });

  it("reads the pins and the address the firmware uses out of its source", () => {
    const header = "class DeviceX { public: bool begin(TwoWire &wire = Wire, uint8_t address = DEVICE_X_ADDR); };\n#define DEVICE_X_ADDR 0x4A\n";
    const sketch = (begin: string) => [{ path: "DeviceX.h", content: header }, { path: "examples/Basic/Basic.ino", content: `const int SDA_PIN = 33;\n#define SCL_PIN 32\nvoid setup() { ${begin} sensor.begin(); }` }];
    expect(firmwareUse(sketch("Wire.begin();"))).toMatchObject({ sda_gpio: 21, scl_gpio: 22, address: 0x4a });
    expect(firmwareUse(sketch("Wire.begin(SDA_PIN, SCL_PIN);"))).toMatchObject({ sda_gpio: 33, scl_gpio: 32 });
    expect(firmwareUse(sketch("// Wire.begin();"))).toMatchObject({ sda_gpio: null });
    expect(firmwareUse([{ path: "examples/Basic/Basic.ino", content: "void setup() { Wire.begin(); dev.begin(Wire, 0x49); }" }]).address).toBe(0x49);
  });
});

describe("mutations on the circuit", () => {
  const spec = fixtureSpec();
  const base = buildCircuit(spec, fixtureFacts());
  const outcome = (name: (typeof BREAKS)[number]) => {
    const mutated = applyMutation(name, base, []);
    return { mutated, bus: busFromCircuit(mutated.circuit, spec, firmware), failed: checkCircuit(mutated.circuit).filter((c) => !c.pass).map((c) => c.name) };
  };

  it("no pull-ups: bus dead and check fails", () => {
    const { bus, failed } = outcome("no-pullups");
    expect(bus.device_answers).toBe(false);
    expect(bus.faults.map((f) => f.code)).toEqual(["pullup", "pullup"]);
    expect(bus.faults[0].message).toMatch(/SDA has no pull-up resistor to 3V3/);
    expect(failed).toEqual(["pull-up on SDA present and inside the I2C range", "pull-up on SCL present and inside the I2C range"]);
  });

  it("flipped strap: every check still passes, the device has moved to 0x49", () => {
    const { mutated, bus, failed } = outcome("flip-strap");
    expect(mutated.applied).toMatch(/ADD0 moved from GND to SUPPLY.*0x49 instead of 0x48/);
    expect(failed).toEqual([]);
    expect(bus).toMatchObject({ device_answers: true, address: 0x49 });
    expect(selectedRow(base)!.address).toBe(0x48); // the base circuit is untouched
  });

  it("swapped SDA/SCL: bus dead and the reach check fails", () => {
    const { bus, failed } = outcome("swap-bus");
    expect(bus.faults.map((f) => f.code)).toEqual(["swapped"]);
    expect(failed).toEqual(["ESP32 SDA (GPIO21) reaches the part's SDA pin", "ESP32 SCL (GPIO22) reaches the part's SCL pin"]);
  });

  it("5 V rail on a 3.6 V part: part absent, range check fails", () => {
    const { bus, failed } = outcome("rail-5v");
    expect(bus.faults.map((f) => f.code)).toEqual(["supply", "mcu-overvoltage"]);
    expect(bus.faults[0].message).toMatch(/rail is 5 V; the datasheet allows 1.8 to 3.6 V/);
    expect(failed).toEqual(["rail voltage inside the supply range of V+", "pull-up rail within the ESP32 pin limit"]);
  });

  it("changes only address literals in the driver", () => {
    const files = [{ path: "DeviceX.h", content: "bool begin(TwoWire &wire = Wire, uint8_t address = 0x48);\nstatic const uint8_t REG_X = 0x48; // not an address line\n" }];
    const changed = changeDriverAddress(files, 0x48, 0x49)!;
    expect(changed[0].content).toContain("uint8_t address = 0x49");
    expect(changed[0].content).toContain("REG_X = 0x48");
    expect(changeDriverAddress([{ path: "DeviceX.h", content: "int x;" }], 0x48, 0x49)).toBeNull();
  });
});

// The whole gate on a hand-written driver for the fixture part (needs g++; PlatformIO and ato are stubbed out).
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

let hasCompiler = true;
try {
  execFileSync("g++", ["--version"], { stdio: "ignore" });
} catch {
  hasCompiler = false;
}

describe.skipIf(!hasCompiler)("kit gate: first contact on the generated circuit", () => {
  const outRoot = mkdtempSync(join(tmpdir(), "kit-test-"));
  const options = { outRoot };
  beforeAll(() => {
    process.env.ATO_CMD = "/nonexistent/ato"; // circuit compile is skipped, as on a machine without atopile
    process.env.PIO_CMD = "true"; // the ESP32 build of a changed driver is not what these tests are about
    const files = [{ path: "DeviceX.h", content: HEADER }, { path: "DeviceX.cpp", content: SOURCE }, { path: "examples/Basic/Basic.ino", content: SKETCH }, { path: "README.md", content: "" }];
    const base = {
      mpn: "ACM1234", spec: fixtureSpec(), files, driver_evidence: { compiled: true, reason: "", keenable: { usd: 0 }, seconds: { total: 0 } }, driver_dir: join(outRoot, "_driver", "ACM1234"),
      circuit_facts: fixtureFacts(), circuit_error: null, seconds: { driver: 0, circuit_facts: 0 }, keenable_usd: { driver: 0, circuit: 0 }, ato_cache: null,
    };
    mkdirSync(join(outRoot, "ACM1234"), { recursive: true });
    writeFileSync(join(outRoot, "ACM1234", "base.json"), JSON.stringify(base));
  });

  it("proves the unbroken kit, in the vision's words", async () => {
    const run = await runKit("ACM1234", options);
    expect(run.evidence.failed).toEqual([]);
    expect(run.proven).toBe(true);
    expect(run.gate.firstContact.reason).toMatch(/reached the part at 0x48 \(ADD0 = GND\) on GPIO21\/GPIO22 and read 2 byte/);
    expect(run.gate.examples).toMatchObject({ passed: 3, total: 3, pass: true });
    expect(run.evidence.verdict).toMatch(/^proven against the datasheet in simulation, \d{4}-\d\d-\d\d: /);
    expect(run.evidence.verdict).toMatch(/Circuit: draft; passes our datasheet-consistency checks/);
    expect(run.evidence.verdict).not.toMatch(/silicon|safe to fabricate/);
    expect(run.gate.compile.circuit.skipped).toBe(true);
    expect(run.svg).toContain("<svg");
  }, 60_000);

  const broken: [(typeof BREAKS)[number], RegExp, ("compile" | "checks" | "firstContact" | "examples")[]][] = [
    ["no-pullups", /^not proven: first contact failed: SDA has no pull-up resistor to 3V3/, ["firstContact", "checks", "examples"]],
    ["flip-strap", /^not proven: first contact failed: the firmware talks to 0x48; on this circuit ADD0 = 3V3 selects 0x49/, ["firstContact", "examples"]],
    ["swap-bus", /^not proven: first contact failed: SDA and SCL are swapped/, ["firstContact", "checks", "examples"]],
    ["driver-address", /^not proven: first contact failed: the firmware talks to 0x49; on this circuit ADD0 = GND selects 0x48/, ["firstContact", "examples"]],
    ["rail-5v", /^not proven: first contact failed: the rail is 5 V; the datasheet allows 1.8 to 3.6 V on V\+/, ["firstContact", "checks", "examples"]],
  ];
  it.each(broken)("%s flips the kit to not proven with its own reason", async (mutate, reason, gates) => {
    const run = await runKit("ACM1234", { ...options, mutate });
    expect(run.proven).toBe(false);
    expect(run.evidence.mutation_applied).not.toBeNull();
    expect(run.evidence.verdict).toMatch(reason);
    expect(run.evidence.failed.map((f) => f.gate)).toEqual(gates);
    expect(run.gate.examples.passed).toBe(0);
  }, 60_000);

  it("misses a circuit that is wrong only where nothing executes: pull-ups of 10 kOhm still pass", async () => {
    const run = await runKit("ACM1234", { ...options, mutate: "pullup-10k" });
    expect(run.proven).toBe(true);
  }, 60_000);
});
