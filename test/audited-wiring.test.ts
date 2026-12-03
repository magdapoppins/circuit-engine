import { describe, expect, it } from "vitest";
import { busFromCircuit } from "../src/lib/kit/bus";
import { buildCircuit, toAto, toSvg, type Circuit } from "../src/lib/kit/circuit";
import { checkCircuit } from "../src/lib/kit/checks";
import type { CircuitFacts, PinFact } from "../src/lib/kit/facts";

const pin = (number: string, name: string, role: PinFact["role"] = "other", tie: PinFact["tie"] = "external"): PinFact =>
  ({ number, name, role, tie, function: "" });
const ti = (model: string) => `https://ti.com/lit/ds/symlink/${model.toLowerCase()}.pdf`;
const sht4x = "https://sensirion.com/media/documents/33FD6951/6555C40E/Sensirion_Datasheet_SHT4x.pdf";
const factsFor = (mpn: string, source_url: string, pins: PinFact[]): CircuitFacts => ({
  mpn, source_url, pins, fetched_at: "2026-12-03T00:00:00Z", package: null,
  supply: [], pullups_required: true, pullup_ohm: null,
  address_pins: [], address_table: [{ address: 0x40, straps: {}, variant: null }],
  decoupling: [], agreed: 0, disputed: [],
});
const build = (facts: CircuitFacts) => buildCircuit({ mpn: facts.mpn, i2c_addresses: [0x40] }, facts);
const sense = (c: Circuit) => checkCircuit(c).find((check) => check.name === "differential sense pins span a shunt or source");
const illegalOpen = (c: Circuit) => checkCircuit(c).filter((check) => check.name === "datasheet permits the pin to be unconnected");

// Datasheet fixtures contain only pad identities and the audited facts, not model output.
describe("datasheet-backed shunt topology", () => {
  it.each([
    ["INA219", [pin("1", "IN+"), pin("2", "IN–")], "1", "2"],
    ["INA226", [pin("10", "IN+"), pin("9", "IN−"), pin("8", "VBUS")], "10", "9"],
  ] as const)("puts the %s example resistor across the signed sense pins", (model, pads, positive, negative) => {
    // INA219 p.25 §9.2; INA226 p.15 §6.5.1: 20 mV across 2 mΩ at 10 A.
    const circuit = build(factsFor(model, ti(model), [...pads]));
    const netOf = (number: string) => circuit.part.pins.find((p) => p.number === number)?.net;
    expect(netOf(positive)).toBe("SHUNT_LINE");
    expect(netOf(negative)).toBe("SHUNT_LOAD");
    if (model === "INA226") expect(netOf("8")).toBe(netOf(negative)); // p.15: VBUS measures IN–, on the example's load side.
    expect(circuit.passives.find((p) => p.purpose === "shunt")).toMatchObject({
      kind: "resistor", value: 0.002, a: netOf(positive), b: netOf(negative), source_url: ti(model),
    });
    expect(toAto(circuit)).toContain("n_shunt_line ~> rshunt ~> n_shunt_load");
    expect(toSvg(circuit)).toContain("RSHUNT 2mΩ");
    expect(sense(circuit)?.pass).toBe(true);
    circuit.passives = circuit.passives.filter((p) => p.purpose !== "shunt");
    expect(sense(circuit)).toMatchObject({ pass: false, detail: expect.stringContaining("no direct positive resistor shunt") });
    circuit.part.pins.find((p) => p.number === negative)!.net = netOf(positive)!;
    expect(sense(circuit)).toMatchObject({ pass: false, detail: expect.stringContaining("both pins are on SHUNT_LINE") });
  });

  it("keeps polarities distinct but does not invent a resistor for an unaudited source or pinout", () => {
    const otherSource = build(factsFor("INA219", "https://example.test/ina219.pdf", [pin("1", "IN+"), pin("2", "IN–")]));
    const otherPinout = build(factsFor("INA219", ti("INA219"), [pin("8", "IN+"), pin("7", "IN–")]));
    for (const circuit of [otherSource, otherPinout]) {
      expect(circuit.part.pins.map((p) => p.net)).toEqual(["EXT_IN_PLUS", "EXT_IN_MINUS"]);
      expect(circuit.passives.some((p) => p.purpose === "shunt")).toBe(false);
      expect(sense(circuit)?.pass).toBe(false);
    }
  });
});

describe("evidenced no-connects", () => {
  it.each([
    // INA226 p.12 §6.3.1.2: unused Alert can be left floating without impacting operation.
    ["INA226", "3", "Alert", "p.12"],
    // TMP4719 p.4 Pin Functions: T_CRIT and ALERT can float if not in use.
    ["TMP4719", "7", "T_CRIT", "p.4"],
    ["TMP4719", "8", "ALERT", "p.4"],
  ])("accepts unused %s pin %s %s only on the audited pad and source", (model, number, name, page) => {
    const url = ti(model);
    const circuit = build(factsFor(model, url, [pin(number, name, "other", "open")]));
    expect(circuit.part.pins[0]).toMatchObject({ net: null, no_connect: true, why: expect.stringContaining(page) });
    expect(illegalOpen(circuit)).toEqual([]);
    circuit.part.pins[0].number = "22";
    expect(illegalOpen(circuit)).toHaveLength(1);
    circuit.part.pins[0].number = number;
    circuit.datasheet.source_url = `https://example.test${new URL(url).pathname}`;
    expect(illegalOpen(circuit)).toHaveLength(1);
    circuit.datasheet.source_url = url;
    circuit.part.pins[0].no_connect = false;
    expect(illegalOpen(circuit)).toHaveLength(1);
  });
});

describe("supply construction", () => {
  it.each(["SHT40", "SHT45"])("adds the %s VDD bypass from Figure 1 (p.3)", (model) => {
    const facts = factsFor(model, sht4x, [pin("3", "VDD", "supply"), pin("4", "VSS", "ground")]);
    const circuit = build(facts);
    expect(circuit.passives).toContainEqual(expect.objectContaining({ value: 100e-9, a: "3V3", b: "GND", for_pin: "VDD", source_url: sht4x }));
    const decap = (c: Circuit) => checkCircuit(c).find((check) => check.name === "supply pin VDD decoupled as the datasheet says");
    expect(decap(circuit)).toMatchObject({ pass: true, detail: expect.stringContaining("Figure 1") });
    circuit.passives = circuit.passives.filter((p) => p.kind !== "capacitor");
    expect(decap(circuit)?.pass).toBe(false);
    expect(decap(build({ ...facts, source_url: "https://example.test/sht4x.pdf" }))?.pass).toBe(false);
    expect(decap(build({ ...facts, disputed: [{ key: "decap:VDD", seen: ["1e-7", "1e-6"] }] }))?.pass).toBe(false);
  });

  it("does not put the PASCO2V15 emitter on 3.3 V or move its capacitor there", () => {
    const facts = factsFor("PASCO2V15", "https://example.test/pasco2v15.pdf", [pin("1", "VDD3.3", "supply"), pin("10", "VDD5", "supply")]);
    facts.supply = [{ pin: "VDD3.3", min_v: 3, max_v: 3.6, abs_max_v: 3.6 }, { pin: "VDD5", min_v: 4.45, max_v: 5.5, abs_max_v: 5.5 }];
    facts.decoupling = [{ pin: "VDD5", farad: 100e-9 }]; // Synthetic sentinel, not a component recommendation.
    const circuit = build(facts);
    expect(circuit.part.pins[0].net).toBe("3V3");
    expect(circuit.part.pins[1]).toMatchObject({ net: null, no_connect: false, why: expect.stringContaining("separate supply") });
    expect(circuit.passives.some((p) => p.for_pin === "VDD5")).toBe(false);
    expect(checkCircuit(circuit)).toContainEqual(expect.objectContaining({ name: "rail voltage inside the supply range of VDD5", pass: false }));
    const firmware = { sda_gpio: 21, scl_gpio: 22, pins_from: "test", address: 0x40, address_from: "test" };
    expect(busFromCircuit(circuit, { supply: { min_v: null, max_v: null } }, firmware).faults).toContainEqual(
      expect.objectContaining({ code: "supply", message: expect.stringContaining("4.45 V on VDD5") }),
    );
  });
});
