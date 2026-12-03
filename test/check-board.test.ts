// FirstAck check, static part: the customer's KiCad netlist read against the stored datasheet facts.
// Fixtures: the d-kicad board (ESP32-C3-WROOM-02 + TMP117) and its ten planted faults, exported with kicad-cli.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { analyseBoard, railOf } from "@/lib/check/board";
import { loadFacts } from "@/lib/check/facts";
import { gpioOf, moduleFor } from "@/lib/check/mcu";
import { netOf, parseNetlist, parsePassiveValue, parseSexpr, passives } from "@/lib/check/netlist";
import { scanFirmware } from "@/lib/check/scan";

const FIX = join(__dirname, "fixtures", "check");
const KIT = join(FIX, "kit");
const net = (name: string) => parseNetlist(readFileSync(join(FIX, name), "utf8"));
const board = (name: string, mpn = "TMP117") => analyseBoard(net(name), [{ ref: "U3", mpn }], undefined, (m) => loadFacts(m, KIT));
const ids = (name: string) => board(name).findings.map((f) => f.id);

describe("netlist reader", () => {
  it("reads S-expressions with quoted strings and escapes", () => {
    expect(parseSexpr('(a "b \\"c\\"" (d e) "")')).toEqual([["a", 'b "c"', ["d", "e"], ""]]);
    expect(() => parseSexpr("(a (b)")).toThrow(/unbalanced/);
  });
  it("reads components, nets and pin names (KiCad 10 appends the pin number to the pin function)", () => {
    const n = net("board/tmpnode.net");
    expect(n.components.get("U3")).toMatchObject({ value: "TMP117AIDRVR", part: "TMP117xxDRV", fields: { MPN: "TMP117AIDRVR" } });
    expect(netOf(n, "U3", "5")?.name).toBe("/+3V3");
    expect(netOf(n, "U3", "5")?.nodes.find((node) => node.ref === "U3")?.name).toBe("V+");
    expect(netOf(n, "U2", "12")?.nodes.find((node) => node.ref === "U2")?.name).toBe("IO21/TXD");
    expect(passives(n).find((p) => p.ref === "R7")).toMatchObject({ kind: "resistor", value: 4700 });
  });
  it("refuses what is not a KiCad netlist", () => {
    expect(() => parseNetlist("(kicad_sch (version 1))")).toThrow(/not a KiCad netlist/);
  });
  it("reads passive values", () => {
    expect(parsePassiveValue("4k7", "resistor")).toBe(4700);
    expect(parsePassiveValue("5k1", "resistor")).toBe(5100);
    expect(parsePassiveValue("10k", "resistor")).toBe(10000);
    expect(parsePassiveValue("4.7 kΩ", "resistor")).toBe(4700);
    expect(parsePassiveValue("47R", "resistor")).toBe(47);
    expect(parsePassiveValue("330", "resistor")).toBe(330);
    expect(parsePassiveValue("100n", "capacitor")).toBeCloseTo(1e-7, 12);
    expect(parsePassiveValue("0.1uF", "capacitor")).toBeCloseTo(1e-7, 12);
    expect(parsePassiveValue("100", "capacitor")).toBeNull();
    expect(parsePassiveValue("DNP", "resistor")).toBeNull();
  });
});

describe("MCU table", () => {
  it("maps pin names to GPIOs", () => {
    const c3 = moduleFor("ESP32-C3-WROOM-02")!;
    expect(gpioOf(c3, "IO6")).toBe(6);
    expect(gpioOf(c3, "IO21/TXD")).toBe(21);
    expect(gpioOf(c3, "3V3")).toBeNull();
    const wroom = moduleFor("ESP32-WROOM-32E")!;
    expect(wroom.id).toBe("esp32-wroom-32");
    expect(gpioOf(wroom, "RXD0/IO3")).toBe(3);
    expect(gpioOf(wroom, "SENSOR_VP")).toBe(36);
    expect(moduleFor("ESP32-S3-WROOM-1")!.arduino).toMatchObject({ sda: 8, scl: 9 });
    expect(moduleFor("ESP32-C6-MINI-1")).toBeNull();
  });
});

describe("the board, from the netlist", () => {
  it("clean board: address from the strap, GPIOs, pull-ups, decoupling, rail", () => {
    const view = board("board/tmpnode.net");
    expect(view.cannot_judge).toEqual([]);
    expect(view.mcu).toMatchObject({ ref: "U2" });
    const part = view.parts[0];
    expect(part).toMatchObject({ address: 0x48, sda_gpio: 6, scl_gpio: 7, silent: [] });
    expect(part.straps).toEqual([{ pin: "ADD0", level: "GND", net: "/GND", via: null }]);
    expect(part.pullups.sda.map((r) => [r.ref, r.ohm, r.volts])).toEqual([["R7", 4700, 3.3]]);
    expect(part.pullups.scl.map((r) => r.ref)).toEqual(["R8"]);
    expect(part.decoupling.map((c) => c.ref)).toContain("C6");
    expect(part.supply[0]).toMatchObject({ pin: "V+", volts: 3.3 });
    expect(part.supply[0].from).toMatch(/regulator U1/);
    expect(view.findings.filter((f) => f.severity !== "info")).toEqual([]);
  });
  it("infers a rail from a regulator output or a net name, and says which", () => {
    const n = net("board/tmpnode.net");
    expect(railOf(n, "/+3V3")).toMatchObject({ volts: 3.3 });
    expect(railOf(n, "/VBUS")).toMatchObject({ volts: 5 });
    expect(railOf(n, "/VBUS").from).toMatch(/net name/);
    expect(railOf(n, "/SDA").volts).toBeNull();
    expect(railOf(n, "/GND").volts).toBe(0);
  });
  it("strap on the supply selects 0x49, on SDA 0x4A", () => {
    expect(board("faults/strap_vcc.net").parts[0]).toMatchObject({ address: 0x49, silent: [] });
    expect(board("faults/strap_sda.net").parts[0]).toMatchObject({ address: 0x4a, silent: [] });
  });
  it("a floating strap has no address", () => {
    const view = board("faults/strap_float.net");
    expect(view.parts[0].address).toBeNull();
    expect(view.findings.find((f) => f.id === "address_undefined")?.what).toMatch(/ADD0 is on nothing \(floating\)/);
  });
  it("exchanged lines land on the other GPIOs", () => {
    expect(board("faults/swap_sda_scl.net").parts[0]).toMatchObject({ sda_gpio: 7, scl_gpio: 6 });
  });
  it("missing pull-ups, missing decoupling, module on 5 V, bus on strapping pins", () => {
    expect(ids("faults/no_pullups.net")).toContain("pullup_missing");
    expect(board("faults/no_pullups.net").parts[0].silent.length).toBeGreaterThan(0);
    expect(ids("faults/no_decoupling.net")).toContain("decoupling_missing");
    const hot = board("faults/mcu_on_5v.net");
    expect(hot.findings.find((f) => f.id === "mcu_supply_out_of_range")?.what).toMatch(/VBUS, 5 V \(inferred from the net name "VBUS"/);
    const strap = board("faults/i2c_on_strap_pins.net");
    expect(strap.parts[0]).toMatchObject({ sda_gpio: 8, scl_gpio: 9 });
    expect(strap.findings.filter((f) => f.id === "strapping_pin")).toHaveLength(2);
  });
  it("every finding names its evidence and a source", () => {
    for (const fault of ["strap_float", "no_pullups", "no_decoupling", "mcu_on_5v", "i2c_on_strap_pins"]) {
      for (const f of board(`faults/${fault}.net`).findings.filter((x) => x.severity !== "info")) {
        expect(f.netlist_evidence.refs.length, f.id).toBeGreaterThan(0);
        expect(f.datasheet?.url, f.id).toMatch(/^https:\/\//);
        expect(f.fix.length, f.id).toBeGreaterThan(10);
      }
    }
  });
  it("cannot judge: unknown part, unknown MCU, missing reference", () => {
    expect(board("board/tmpnode.net", "BME280").cannot_judge[0]).toMatch(/no stored facts for BME280/);
    const n = net("board/tmpnode.net");
    expect(analyseBoard(n, [{ ref: "U9", mpn: "TMP117" }], undefined, (m) => loadFacts(m, KIT)).cannot_judge[0]).toMatch(/no component U9/);
    expect(analyseBoard(n, [{ ref: "U3", mpn: "TMP117" }], "U1", (m) => loadFacts(m, KIT)).cannot_judge[0]).toMatch(/not an MCU module we hold pin facts for/);
  });
  it("finds the stored kit from a longer ordering code", () => {
    expect(loadFacts("TMP117AIDRVR", KIT)).toMatchObject({ ok: true, facts: { mpn: "TMP117" } });
    expect(loadFacts("TMP", KIT).ok).toBe(false);
  });
});

describe("firmware, read", () => {
  it("finds Wire.begin pins and the address with file:line", () => {
    const files = [{ path: "tmpnode.ino", content: readFileSync(join(FIX, "fw/tmpnode/tmpnode.ino"), "utf8") }];
    const scan = scanFirmware(files, { sda: 8, scl: 9 });
    expect(scan.begin).toMatchObject({ sda: 6, scl: 7, default_pins: false, where: "tmpnode.ino:18" });
    expect(scan.addresses).toEqual([{ address: 0x48, where: "tmpnode.ino:4", call: "tmpnode.ino:9" }]);
  });
  it("a bare Wire.begin() means the variant's default pins", () => {
    const scan = scanFirmware([{ path: "a.ino", content: "#include <Wire.h>\nvoid setup() {\n  Wire.begin();\n  Wire.beginTransmission(0x49);\n}\n" }], { sda: 8, scl: 9 });
    expect(scan.begin).toMatchObject({ sda: 8, scl: 9, default_pins: true, where: "a.ino:3" });
    expect(scan.addresses[0]).toMatchObject({ address: 0x49, where: "a.ino:4" });
  });
});
