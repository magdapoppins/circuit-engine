import { describe, expect, it } from "vitest";
import { checkCircuit } from "@/lib/kit/checks";
import { buildCircuit, type Circuit, type Passive } from "@/lib/kit/circuit";
import type { AddressRow, PinFact } from "@/lib/kit/facts";

const pin = (number: string, name: string, extra?: Partial<PinFact>): PinFact => ({
  number, name, role: "other", tie: "external", function: "Signal", ...extra,
});
const fixedAddress: AddressRow = { address: 0x48, variant: null, straps: {} };

// Synthetic support wiring, not a reconstruction of any manufacturer pinout.
function fixture(extra: PinFact[], mpn = "TEST-I2C", addressTable = [fixedAddress]) {
  const source_url = ["ADS1115", "INA228", "TMP117"].includes(mpn)
    ? `https://www.ti.com/lit/ds/symlink/${mpn.toLowerCase()}.pdf` : "https://example.com/datasheet.pdf";
  return buildCircuit({ mpn, i2c_addresses: [0x48] }, {
    mpn, source_url, fetched_at: "", package: null,
    pins: [pin("21", "SDA", { role: "i2c_sda" }), pin("22", "SCL", { role: "i2c_scl" }),
      pin("23", "GND", { role: "ground" }), pin("24", "V+", { role: "supply" }), ...extra],
    supply: [{ pin: "V+", min_v: 1.8, max_v: 3.6, abs_max_v: null }],
    pullups_required: false, pullup_ohm: null,
    address_pins: Object.keys(addressTable[0]?.straps ?? {}), address_table: addressTable,
    decoupling: [{ pin: "V+", farad: 100e-9 }], agreed: 1, disputed: [],
  });
}

const openChecks = (circuit: Circuit, sources?: readonly PinFact[]) =>
  checkCircuit(circuit, sources).filter(({ name }) => name === "datasheet permits the pin to be unconnected");
const senseChecks = (circuit: Circuit, sources?: readonly PinFact[]) =>
  checkCircuit(circuit, sources).filter(({ name }) => name === "differential sense pins span a shunt or source");
const warnings = (circuit: Circuit) => checkCircuit(circuit).filter(({ detail }) => detail.startsWith("Warning:"));
const supplyGate = (circuit: Circuit) => checkCircuit(circuit).find(({ name }) => name === "rail voltage inside the supply range of V+");

describe("unconnected signal pins", () => {
  // TI ADS1115 (https://www.ti.com/lit/ds/symlink/ads1115.pdf), p.3 DGS pin table; p.29 permits
  // floating unused analog inputs and ALERT/RDY. Test function strings paraphrase those permissions.
  const ads = [
    pin("2", "ALERT/RDY", { tie: "open", function: "Open-drain comparator or conversion-ready output; connect to VDD with a pull-up." }),
    pin("6", "AIN2", { tie: "open", function: "Analog input 2" }),
    pin("7", "AIN3", { tie: "open", function: "Analog input 3" }),
  ];
  it("rejects generated NC markings without source permission", () => {
    const circuit = fixture(ads, "ADS1115");
    circuit.part.package = "DGS";
    expect(circuit.part.pins.slice(-3).every((p) => p.no_connect)).toBe(true);
    expect(checkCircuit(circuit).find(({ name }) => name === "every pin connected or explicitly no-connect")?.pass).toBe(true);
    expect(openChecks(circuit)).toEqual(ads.map(({ number, name }) => ({
      name: "datasheet permits the pin to be unconnected", pass: false,
      detail: `ADS1115 pin ${number} ${name} is a datasheet signal pin but the circuit leaves it unconnected (datasheet p.3)`,
    })));
  });

  it("uses the source pin table by number before falling back to circuit text", () => {
    const allowed = ads.map((p) => ({ ...p, function: p.number === "2"
      ? "Alert output. If unused, ALERT/RDY may be left unconnected."
      : "Analog input. Unused analog inputs may be left floating." }));
    expect(openChecks(fixture(allowed, "ADS1115"), ads)).toHaveLength(3);
    expect(openChecks(fixture(ads, "ADS1115"), allowed)).toEqual([]);
    expect(openChecks(fixture(allowed, "ADS1115"))).toEqual([]);
  });

  it("honors the legacy agreed open tie for a dedicated open-drain alert, not a bare NC mark", () => {
    const alert = pin("1", "ALERT", { tie: "open", function: "Open-drain alert" });
    const circuit = fixture([alert]);
    expect(openChecks(circuit)).toEqual([]);
    expect(openChecks(circuit, [{ ...alert, tie: "external" }])).toHaveLength(1);
    circuit.part.pins.at(-1)!.why = "unconnected in this drawing";
    expect(openChecks(circuit)).toHaveLength(1);
    circuit.part.pins.at(-1)!.net = "INT";
    expect(openChecks(circuit)).toHaveLength(1); // The conflicting NC mark is still present.
  });

  it.each(["N.C.", "DNC", "no-connect"])("accepts exact NC label %s", (name) => {
    expect(openChecks(fixture([pin("1", name, { role: "no_connect" })]))).toEqual([]);
  });

  it.each([
    "Output; must not be left open.", "Never float this pin.",
    "Do not assume the pin may be left unconnected.", "The pin may be left open only when testing.",
    "Always connect to a defined voltage; do not leave floating.", "The pin may be left floating, but only at reset.",
  ])("does not read permission into %s", (description) => {
    const source = pin("1", "NC/INT", { role: "no_connect", tie: "open", function: description });
    const circuit = fixture([source]);
    circuit.part.pins.at(-1)!.why = "may be left floating";
    const [failure] = openChecks(circuit);
    expect(failure).toMatchObject({ pass: false });
    expect(failure.detail).not.toContain("datasheet p.");
  });

  it("honors structured source permission and only cites supplied pages for generic parts", () => {
    const source = pin("1", "INT", { tie: "open" });
    const circuit = fixture([source]);
    const permitted = [{ ...source, may_float: true }];
    const cited = [{ ...source, page: 8 }];
    expect(openChecks(circuit, permitted)).toEqual([]);
    expect(openChecks(circuit, cited)[0].detail).toContain("(datasheet p.8)");
  });

  it("requires a complete unambiguous datasheet OPEN address strap", () => {
    const addr = pin("1", "ADDR", { role: "address", tie: "open" });
    const row: AddressRow = { ...fixedAddress, straps: { ADDR: "OPEN" } };
    const circuit = fixture([addr], "TEST-I2C", [row]);
    expect(openChecks(circuit)).toEqual([]);
    circuit.datasheet.address_table.push({ ...row, address: 0x49 });
    expect(openChecks(circuit)).toHaveLength(1);
    circuit.datasheet.address_table = [{ ...row, straps: { ADDR: "GND" } }];
    expect(openChecks(circuit)).toHaveLength(1);
  });
});

describe("differential sense wiring", () => {
  // TI INA228 (https://www.ti.com/lit/ds/symlink/ina228.pdf), p.3 IN+ on pin 10 and IN– on pin 9;
  // p.12 describes current measurement across an external shunt.
  const ina = [pin("10", "IN+"), pin("9", "IN–")];
  const load = "LOAD";
  const line = "LINE";
  function pair(pins = ina, mpn = "INA228") {
    const circuit = fixture(pins, mpn);
    const [positive, negative] = circuit.part.pins.slice(-2);
    positive.net = line;
    negative.net = load;
    return { circuit, positive, negative };
  }
  const shunt = (a = load, b = line, value = 0.01): Passive => ({
    ref: "R99", kind: "resistor", purpose: "pullup", value, a, b, for_pin: null, origin: "datasheet", source_url: "",
  });

  it("finds the polarity in the facts despite layout labels and rejects common or missing nets", () => {
    const { circuit, positive, negative } = pair();
    positive.name = negative.name = "layout alias";
    negative.net = line;
    let [result] = senseChecks(circuit, ina);
    expect(result).toMatchObject({ pass: false });
    expect(result.detail).toContain("pin 10 IN+ and pin 9 IN–: both pins are on LINE (datasheet p.12)");
    negative.net = null;
    [result] = senseChecks(circuit, ina);
    expect(result).toMatchObject({ pass: false, detail: expect.stringContaining("sense nets are missing") });
    circuit.part.pins.pop();
    expect(senseChecks(circuit, ina)[0]).toMatchObject({ pass: false });
  });

  it("requires a direct positive finite resistor or an explicit source across both endpoints", () => {
    const { circuit } = pair();
    circuit.passives.push(shunt(load, "STRAY"), shunt("STRAY", line), { ...shunt(), kind: "capacitor" });
    for (const value of [0, -0.01, Infinity, NaN]) circuit.passives.push(shunt(load, line, value));
    expect(senseChecks(circuit)[0]).toMatchObject({ pass: false, detail: expect.stringContaining("no direct positive resistor shunt") });
    const straySource = { ...circuit, sense_sources: [{ a: load, b: "STRAY" }] };
    const directSource = { ...circuit, sense_sources: [{ a: line, b: load }] };
    expect(senseChecks(straySource)[0].pass).toBe(false);
    expect(senseChecks(directSource)[0].pass).toBe(true);
    circuit.passives.push(shunt());
    expect(senseChecks(circuit)[0].pass).toBe(true);
  });

  it.each([["VIN+", "VIN−"], ["AIN+", "AIN—"], ["AIN0+", "AIN0-"]])("recognizes %s and %s", (a, b) => {
    const { circuit } = pair([pin("1", a), pin("2", b)], "TEST-I2C");
    expect(senseChecks(circuit)[0].pass).toBe(false);
    circuit.passives.push(shunt());
    expect(senseChecks(circuit)[0].pass).toBe(true);
  });

  it("does not assume unsigned AIN channels form a pair or infer a pair from a layout rename", () => {
    const sources = [pin("1", "AIN0"), pin("2", "AIN1")];
    const { circuit, positive, negative } = pair(sources, "TEST-ADC");
    expect(senseChecks(circuit)).toEqual([]);
    positive.name = "IN+";
    negative.name = "IN-";
    const declaredPair = { ...circuit, datasheet: { ...circuit.datasheet, pins: sources,
      sense_pairs: [{ positive: "1", negative: "2", page: 6 }] } };
    expect(senseChecks(circuit, sources)).toEqual([]);
    expect(senseChecks(declaredPair)[0]).toMatchObject({
      pass: false, detail: expect.stringContaining("pin 1 AIN0 and pin 2 AIN1: no direct positive resistor shunt or explicit source spans LINE and LOAD (datasheet p.6)"),
    });
    circuit.passives.push(shunt());
    expect(senseChecks(declaredPair)[0].pass).toBe(true);
  });
});

describe("conditional supply advisories", () => {
  // TI TMP117 (https://www.ti.com/lit/ds/symlink/tmp117.pdf), p.5: 1.7–5.5 V at −55 to 70 °C;
  // 1.8–5.5 V at −55 to 150 °C. Only the V+ operating range is from that datasheet here.
  it.each([[1.69, false, false], [1.7, true, true], [1.79, true, true], [1.8, false, true], [3.3, false, true]])(
    "advises on the flattened 1.7 V minimum at %s V without changing the existing gate", (voltage, relies, gate) => {
      const circuit = fixture([], "TMP117");
      circuit.mcu.rail.voltage = voltage;
      circuit.datasheet.supply[0] = { pin: "V+", min_v: 1.7, max_v: 5.5, abs_max_v: null };
      const [warning] = warnings(circuit);
      expect(warning).toMatchObject({ pass: true, detail: expect.stringContaining("1.7 V minimum lacks its temperature condition") });
      expect(warning.detail).toContain("−55 to 70 °C");
      expect(warning.detail).toContain("−55 to 150 °C");
      expect(warning.detail).toContain("(datasheet p.5)");
      expect(warning.detail.includes("relies on the lower-voltage range")).toBe(relies);
      expect(supplyGate(circuit)?.pass).toBe(gate);
    },
  );

  it("preserves explicit supply and temperature conditions without inventing a missing one", () => {
    const circuit = fixture([], "TEST-I2C");
    const condition = "External reference enabled; 3.3 V nominal";
    const temperature_condition = "−10 °C ≤ TA ≤ +60 °C";
    const annotated = { ...circuit, datasheet: { ...circuit.datasheet,
      supply: [{ ...circuit.datasheet.supply[0], condition, temperature_condition }] } };
    const [warning] = warnings(annotated);
    expect(warning).toMatchObject({ pass: true, detail: expect.stringContaining(`${condition}; ${temperature_condition}`) });
    expect(warning.detail).not.toContain("datasheet p.");
    circuit.mcu.rail.voltage = 1.7;
    expect(warnings(annotated)).toEqual([]);
    expect(supplyGate(annotated)?.pass).toBe(false);
  });

  it("retains standalone conditional temperature facts as advisories", () => {
    const circuit = fixture([]);
    const annotated = { ...circuit, datasheet: { ...circuit.datasheet,
      temperature: [{ min_c: -20, max_c: 85, condition: "Remote probe enabled", page: 4 }] } };
    expect(warnings(annotated)).toEqual([{
      name: "conditional temperature range", pass: true,
      detail: "Warning: TEST-I2C -20 to 85 °C applies under: Remote probe enabled (datasheet p.4). Check the condition before relying on this range.",
    }]);
  });

  it("keeps a supply condition visible without warning when another row independently covers the rail", () => {
    const circuit = fixture([]);
    const [range] = circuit.datasheet.supply;
    const annotated = { ...circuit, datasheet: { ...circuit.datasheet,
      supply: [range, { ...range, condition: "Low-noise mode" }] } };
    expect(warnings(annotated)).toEqual([]);
    expect(checkCircuit(annotated).find(({ name }) => name === "conditional supply range")?.detail).toContain("Low-noise mode");
  });

  it("does not apply the TMP117 fallback to unrelated parts or other extracted minima", () => {
    const other = fixture([]);
    other.datasheet.supply[0].min_v = 1.7;
    expect(warnings(other)).toEqual([]);
    expect(warnings(fixture([], "TMP117"))).toEqual([]);
  });
});
