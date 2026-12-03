import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyBoardFaults, boardFaults, boardPairs, driverFaults } from "../scripts/faultsweep-model";
import type { LibraryFile } from "../src/lib/driver/generate";
import type { Spec } from "../src/lib/driver/spec";
import { buildCircuit } from "../src/lib/kit/circuit";
import type { CircuitFacts } from "../src/lib/kit/facts";
import { plantDriverFaults } from "../src/lib/kit/mutants";

function board() {
  const pins: CircuitFacts["pins"] = ([
    ["ALERT/ADD1", "other"], ["SEL", "address"], ["SDA", "i2c_sda"], ["SCL", "i2c_scl"], ["VDD", "supply"],
  ] as const).map(([name, role], i) => ({ number: String(i + 1), name, role, function: "", tie: "open" }));
  const circuit = buildCircuit({ mpn: "FIXTURE", i2c_addresses: [0x44] }, {
    mpn: "FIXTURE", source_url: "", fetched_at: "", package: null, pins,
    supply: [], pullups_required: true, pullup_ohm: 4700, decoupling: [], agreed: 0, disputed: [],
    address_pins: [], address_table: [{ address: 0x44, straps: { ADD1: "SCL" }, variant: null }],
  });
  circuit.nets.push({ name: "1V8", kind: "rail", voltage: 1.8, members: [] });
  return circuit;
}

it("enumerates site targets and accounts for unordered disjoint pairs", () => {
  const { faults, unchanged } = boardFaults(board());
  expect(unchanged).toEqual(expect.arrayContaining([
    "strap:ALERT/ADD1[1]->floating", "strap:SEL[2]->floating", "pullup:R1->4700ohm", "supply:VDD[5]->3V3", "gpio:SDA->GPIO21",
  ]));
  expect(new Set([...faults.map(f => f.id), ...unchanged]).size).toBe(faults.length + unchanged.length);
  expect(faults.filter(f => f.kind === "strap")).toHaveLength(8);
  expect(faults.filter(f => f.kind === "pullup-value")).toHaveLength(6);
  expect(faults.filter(f => f.kind === "supply").map(f => f.net)).toEqual(["GND", "1V8", "5V"]);
  const gpios = faults.flatMap(f => f.kind === "gpio" && f.line === "sda" ? [f.gpio] : []);
  expect(gpios).toEqual([
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 22, 23, 25, 26, 27, 32, 33, 34, 35, 36, 37, 38, 39,
  ]);
  const { pairs, incompatible } = boardPairs(faults);
  expect(incompatible).toBe(1083);
  expect(pairs.length + incompatible).toBe(faults.length * (faults.length - 1) / 2);
  expect(pairs.every(([a, b]) => faults.indexOf(a) < faults.indexOf(b) && a.touched.every(site => !b.touched.includes(site)))).toBe(true);
  expect(pairs.some(([a, b]) => a.kind === "swap" && b.id === "gpio:SDA->GPIO39")).toBe(true);
});

it("changes actual wires, GPIOs and passives without changing the original circuit", () => {
  const circuit = board();
  const before = structuredClone(circuit);
  const { faults } = boardFaults(circuit);
  const find = (id: string) => faults.find(f => f.id === id)!;
  const changed = applyBoardFaults(circuit, [find("swap:SDA[3]<->SCL[4]"), find("gpio:SDA->GPIO39"),
    find("pullup:R1->removed"), find("pullup:R2->1000ohm"), find("supply:VDD[5]->5V"), find("strap:ALERT/ADD1[1]->SCL")]);
  expect(changed.part.pins.map(p => p.net)).toEqual(["SCL", null, "SCL", "SDA", "5V"]);
  expect(changed.passives.map(p => [p.ref, p.value])).toEqual([["R2", 1000]]);
  expect(changed.nets.find(n => n.name === "SDA")?.members).toEqual(["ESP32.GPIO39 (SDA)", "U1.4 (SCL)"]);
  expect(changed.nets.find(n => n.name === "5V")).toEqual({ name: "5V", kind: "rail", voltage: 5, members: ["U1.5 (VDD)"] });
  expect(applyBoardFaults(circuit, [find("supply:VDD[5]->1V8")]).nets.find(n => n.name === "1V8")?.voltage).toBe(1.8);
  expect(changed.mcu.rail).toEqual(circuit.mcu.rail);
  expect(changed.datasheet).toEqual(circuit.datasheet);
  expect(circuit).toEqual(before);
});

it("rejects unknown parts and missing or unreviewed sources", () => {
  expect(() => driverFaults({ mpn: "TMP116" } as Spec, [])).toThrow(/No reviewed driver fault adapter/);
  expect(() => driverFaults({ mpn: "TMP117" } as Spec, [])).toThrow(/expected exactly one DeviceX.cpp/);
  expect(() => driverFaults({ mpn: "TMP117" } as Spec, [{ path: "DeviceX.cpp", content: "" }])).toThrow(/differs from the reviewed stored source/);
});

// The saved kit corpus is local and not part of this repository.
const corpus = process.env.FAULTSWEEP_CORPUS;
describe.skipIf(!corpus)("reviewed driver sources", () => {
  it.each([
    ["proven-kit/TMP1075", 5, 11, "REG_TEMPERATURE:-1->0xFF", "REG_TEMPERATURE = 0xFF;"],
    ["proven-kit/TMP117", 4, 9, "REG_TEMP_RESULT:-1->0xFF", "REG_TEMP_RESULT = 0xFF;"],
    ["proven-kit-live/INA226", 5, 12, "kDieIdRegister:+1->0x00", "kDieIdRegister = 0x00;"],
    ["proven-kit-live/AS6221", 3, 7, "REG_TEMPERATURE:-1->0xFF", "REG_TEMPERATURE = 0xFF;"],
  ] as const)("enumerates %s", (path, siteCount, faultCount, register, write) => {
    const { spec, files } = JSON.parse(readFileSync(join(corpus!, path, "base.json"), "utf8")) as { spec: Spec; files: LibraryFile[] };
    const cpp = (files: LibraryFile[]) => files.find(f => f.path === "DeviceX.cpp")!.content;
    const { faults, sites } = driverFaults(spec, files);
    expect(new Set(sites).size).toBe(siteCount);
    expect(faults).toHaveLength(faultCount);
    expect(new Set(faults.map(f => cpp(f.files))).size).toBe(faultCount);
    expect(cpp(faults.find(f => f.id === `register:${register}`)!.files)).toContain(write);
    expect(faults.every(f => cpp(f.files) !== cpp(files) && f.files.filter(x => x.path !== "DeviceX.cpp")
      .every(x => files.some(y => x.path === y.path && x.content === y.content)))).toBe(true);
    for (const planted of plantDriverFaults(spec, files).planted) {
      if (planted.fault === "swap-byte-order" || planted.fault === "scale-x2" && spec.mpn.startsWith("TMP")) {
        expect(faults.some(f => cpp(f.files) === cpp(planted.files))).toBe(true);
      }
    }
    if (spec.mpn === "INA226") {
      expect(faults.filter(f => f.kind === "byte-order").map(f => f.id)).toEqual([
        "byte-order:readRegister16.assembly:swap", "byte-order:read_bus_voltage.assembly:swap",
      ]);
    }
    if (spec.mpn === "AS6221") {
      expect(cpp(faults.find(f => f.id.endsWith(":half"))!.files)).toContain("TEMPERATURE_SCALE_DENOMINATOR = 256.0f;");
      expect(cpp(faults.find(f => f.id.endsWith(":double"))!.files)).toContain("TEMPERATURE_SCALE_DENOMINATOR = 64.0f;");
    }
  });
});
