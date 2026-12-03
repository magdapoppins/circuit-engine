import { describe, expect, it } from "vitest";
import { checkCircuit } from "@/lib/kit/checks";
import { buildCircuit } from "@/lib/kit/circuit";
import { applyMutation } from "@/lib/kit/mutate";
import type { CircuitFacts } from "@/lib/kit/facts";

const facts: CircuitFacts = {
  mpn: "TEST-I2C",
  source_url: "https://example.com/datasheet.pdf",
  fetched_at: "2026-12-03T00:00:00Z",
  package: "DFN-4",
  pins: [
    { number: "1", name: "SDA", role: "i2c_sda", tie: "external", function: "Data" },
    { number: "2", name: "SCL", role: "i2c_scl", tie: "external", function: "Clock" },
    { number: "3", name: "GND", role: "ground", tie: "ground", function: "Ground" },
    { number: "4", name: "VDD", role: "supply", tie: "supply", function: "Supply" },
  ],
  supply: [{ pin: "VDD", min_v: 2, max_v: 3.6, abs_max_v: null }],
  pullups_required: true,
  pullup_ohm: 4700,
  address_pins: [],
  address_table: [{ address: 0x48, straps: {}, variant: null }],
  decoupling: [{ pin: "VDD", farad: 100e-9 }],
  agreed: 1,
  disputed: [],
};

function fixture(pins?: CircuitFacts["pins"]) {
  const circuit = buildCircuit({ mpn: facts.mpn, i2c_addresses: [0x48] }, facts);
  return { ...circuit, datasheet: { ...circuit.datasheet, ...(pins ? { pins } : {}) } };
}

const pinCheckName = (line: string) => `${line} pin number matches the datasheet`;

describe("datasheet I2C pin numbers", () => {
  it("rejects swapped package pin numbers even when the bus nets are correct", () => {
    const circuit = fixture(facts.pins);
    const [sda, scl] = circuit.part.pins;
    [sda.number, scl.number] = [scl.number, sda.number];
    expect(checkCircuit(circuit).filter((check) => !check.pass).map((check) => check.name)).toEqual([
      pinCheckName("SDA"),
      pinCheckName("SCL"),
    ]);
  });

  it.each(["SDA", "SCL"])("rejects a mismatch on %s while the other line still passes", (line) => {
    const circuit = fixture(facts.pins);
    circuit.part.pins.find((pin) => pin.name === line)!.number = "5";
    expect(checkCircuit(circuit).filter((check) => !check.pass).map((check) => check.name)).toEqual([pinCheckName(line)]);
  });

  it("passes matching package pin numbers", () => {
    const checks = checkCircuit(fixture(facts.pins));
    for (const line of ["SDA", "SCL"]) {
      expect(checks.find((check) => check.name === pinCheckName(line))).toMatchObject({ pass: true });
    }
  });

  it("reports missing package pin numbers as explicitly unchecked", () => {
    const checks = checkCircuit(fixture());
    for (const line of ["SDA", "SCL"]) {
      expect(checks.find((check) => check.name === pinCheckName(line))).toMatchObject({
        pass: true,
        detail: expect.stringContaining("pin numbers not checked"),
      });
    }
  });

  it("checks the known line even when the other line's number is missing", () => {
    const circuit = fixture(facts.pins.filter((pin) => pin.role !== "i2c_scl"));
    circuit.part.pins[0].number = "5";
    const checks = checkCircuit(circuit);
    expect(checks.find((check) => check.name === pinCheckName("SDA"))).toMatchObject({ pass: false });
    expect(checks.find((check) => check.name === pinCheckName("SCL"))).toMatchObject({
      pass: true,
      detail: expect.stringContaining("pin numbers not checked"),
    });
  });
});

it("preserves source pin numbers when applying the public pin-numbers break", () => {
  const base = fixture();
  const { circuit } = applyMutation("pin-numbers", base, []);
  expect(checkCircuit(circuit).filter((check) => !check.pass).map((check) => check.name)).toEqual([
    pinCheckName("SDA"), pinCheckName("SCL"),
  ]);
  expect(base.part.pins[0].number).toBe("1");
});
