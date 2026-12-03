import { describe, expect, it } from "vitest";
import { findAddressCollisions, resolveAddress, type I2cDevice } from "@/lib/kit/address";
import { busFromCircuit, explainSilence, firmwareUse } from "@/lib/kit/bus";
import { buildCircuit, selectedRow, type Circuit } from "@/lib/kit/circuit";
import type { AddressRow, CircuitFacts, Level } from "@/lib/kit/facts";
import { applyMutation } from "@/lib/kit/mutate";

const row = (address: number, straps: AddressRow["straps"]): AddressRow => ({ address, straps, variant: null });
const nets: Record<Level, string | null> = { GND: "GND", SUPPLY: "3V3", SDA: "SDA", SCL: "SCL", OPEN: null };
const pin = (number: string, name: string, role: CircuitFacts["pins"][number]["role"] = "address"): CircuitFacts["pins"][number] =>
  ({ number, name, role, tie: "open", function: "" });

// TI TMP117 SNOSD82D p.21, Table 7-2: remove the trailing R/W bit.
const tmpStates = [["GND", 0x48], ["SUPPLY", 0x49], ["SDA", 0x4a], ["SCL", 0x4b]] as const;
// TI INA237 SBOSA20A p.18, Table 7-2: rows are A1; columns are A0, in GND / VS / SDA / SCL order.
const states = ["GND", "SUPPLY", "SDA", "SCL"] as const;
const inaStates = [
  [0x40, 0x41, 0x42, 0x43],
  [0x44, 0x45, 0x46, 0x47],
  [0x48, 0x49, 0x4a, 0x4b],
  [0x4c, 0x4d, 0x4e, 0x4f],
].flatMap((addresses, i) => addresses.map((address, j) => ({ a1: states[i], a0: states[j], address })));

function circuit(mpn: string, address: number, pins: CircuitFacts["pins"], address_table: AddressRow[]) {
  return buildCircuit({ mpn, i2c_addresses: [address] }, {
    mpn, source_url: `https://www.ti.com/lit/ds/symlink/${mpn.toLowerCase()}.pdf`, fetched_at: "", package: null,
    pins, supply: [], pullups_required: null, pullup_ohm: null,
    address_pins: pins.filter(({ role }) => role === "address").map(({ name }) => name),
    address_table, decoupling: [], agreed: 0, disputed: [],
  });
}

const tmp = (address: number = tmpStates[0][1]) => circuit("TMP117", address, [
  // TI TMP117 SNOSD82D p.4, Table 5-1 (WSON pins used by the address and bus checks).
  pin("4", "ADD0"), pin("5", "V+", "supply"), pin("2", "GND", "ground"),
  pin("1", "SCL", "i2c_scl"), pin("6", "SDA", "i2c_sda"),
], tmpStates.map(([level, address]) => row(address, { ADD0: level })));
const ina = (address = inaStates[0].address) => circuit("INA237", address, [
  // TI INA237 SBOSA20A p.3, Table 5-1.
  pin("1", "A1"), pin("2", "A0"),
], inaStates.map(({ a1, a0, address }) => row(address, { A1: a1, A0: a0 })));

function tie(circuit: Circuit, name: string, net: string | null) {
  // Leave the cached nets/straps unchanged: the resolver must use the actual pin connection.
  circuit.part.pins.find((pin) => pin.name === name)!.net = net;
}

describe("address straps", () => {
  it.each(tmpStates)("TMP117 ADD0 on %s selects %i", (level, address) => {
    const wired = tmp();
    tie(wired, "ADD0", nets[level]);
    expect(resolveAddress(wired, 21)).toEqual({
      address, how: `ADD0 on ${nets[level]} selects 0x${address.toString(16).toUpperCase()} (datasheet table p.21)`,
    });
    expect(selectedRow(wired)?.address).toBe(address);
  });

  it.each(inaStates)("INA237 A1=$a1 A0=$a0 selects $address", ({ a1, a0, address }) => {
    const wired = ina();
    tie(wired, "A1", nets[a1]);
    tie(wired, "A0", nets[a0]);
    expect(resolveAddress(wired, 18)).toMatchObject({ address });
  });

  it("uses the circuit's named bus nets and cites the URL when no page is supplied", () => {
    const wired = tmp();
    wired.mcu.sda.net = "DATA_1";
    tie(wired, "ADD0", "DATA_1");
    expect(resolveAddress(wired)).toEqual({
      address: tmpStates[2][1], how: `ADD0 on SDA selects 0x4A (datasheet table: ${wired.datasheet.source_url})`,
    });
  });

  it("rejects floating selectors when the table does not list an open state", () => {
    const wired = tmp();
    tie(wired, "ADD0", null);
    expect(resolveAddress(wired, 21)).toEqual({ error: "ADD0 floating: not allowed by the agreed datasheet table p.21" });
    expect(selectedRow(wired)).toBeNull();
  });

  it("does not mistake an unknown net or missing pin for an explicit open strap", () => {
    const synthetic = circuit("FIXTURE", 0x20, [pin("1", "SEL")], [row(0x20, { SEL: "OPEN" })]);
    expect(resolveAddress(synthetic)).toMatchObject({ address: 0x20 });
    tie(synthetic, "SEL", "UNRELATED");
    expect(resolveAddress(synthetic)).toMatchObject({ error: expect.stringContaining("UNRELATED") });
    synthetic.part.pins = [];
    expect(resolveAddress(synthetic)).toMatchObject({ error: expect.stringContaining("circuit pin") });
  });

  it("does not guess at missing or conflicting rows", () => {
    const wired = ina();
    // Simulate A0 being lost from all agreed address rows but still present in the pin table.
    wired.datasheet.address_pins = ["A1"];
    wired.datasheet.address_table = [row(inaStates[0].address, { A1: "GND" })];
    expect(selectedRow(wired)).toBeNull();
    wired.datasheet.address_table = [row(inaStates[0].address, { A1: "GND", A0: "GND" }), row(inaStates[1].address, { A1: "GND", A0: "GND" })];
    expect(resolveAddress(wired)).toMatchObject({ error: expect.stringContaining("Multiple rows") });
  });

  it("keeps fixed addresses and selects only the fitted ordering variant", () => {
    const fixed = circuit("FIXTURE", 0x30, [], [row(0x30, {})]);
    expect(resolveAddress(fixed)).toMatchObject({ address: 0x30 });
    fixed.datasheet.address_table = [
      { ...row(0x30, {}), variant: "A" }, { ...row(0x31, {}), variant: "B" },
    ];
    expect(selectedRow(fixed)).toBeNull();
    fixed.part.variant = "B";
    expect(resolveAddress(fixed)).toMatchObject({ address: 0x31 });
  });

  it("flip-strap puts TMP117 on 0x49 while firmware still calls 0x48", () => {
    const files = [{ path: "examples/Basic/Basic.ino", content: `void setup() { Wire.begin(); sensor.begin(Wire, ${tmpStates[0][1]}); }` }];
    const mutated = applyMutation("flip-strap", tmp(), files);
    expect(mutated.files).toEqual(files);
    const firmware = firmwareUse(mutated.files);
    const bus = busFromCircuit(mutated.circuit, { supply: { min_v: null, max_v: null } }, firmware);
    expect(bus.address).toBe(tmpStates[1][1]);
    expect(explainSilence(bus, [firmware.address!])).toBe("the firmware talks to 0x48; on this circuit ADD0 = 3V3 selects 0x49, so nothing acknowledged");
  });
});

describe("collision scan", () => {
  const sharedAddress = tmpStates[0][1];
  const sensor = { id: "thermometer", circuit: tmp() };
  const monitor = { id: "monitor", circuit: ina(sharedAddress) };
  // TI TCA9548A SCPS207H p.15, Table 7-1 (all-low address), p.3 Table 4-1 (TSSOP pins).
  const muxAddress = 0x70;
  const muxCircuit = circuit("TCA9548A", muxAddress, [pin("1", "A0"), pin("2", "A1"), pin("21", "A2")], [
    row(muxAddress, { A0: "GND", A1: "GND", A2: "GND" }),
  ]);
  // TI TCA9548A SCPS207H p.17, §7.5.4: enabled channels can be connected simultaneously.
  const mux = (selectedChannels: readonly number[], channels: NonNullable<I2cDevice["mux"]>["channels"]): I2cDevice =>
    ({ id: "mux", circuit: muxCircuit, mux: { selectedChannels, channels } });

  it("reports two parts on the upstream bus regardless of the mux selection", () => {
    expect(findAddressCollisions([sensor, monitor, mux([], {})])).toEqual({
      collisions: [{ address: sharedAddress, devices: [sensor.id, monitor.id] }], errors: [],
    });
  });

  it("only connects downstream devices when their channel is selected", () => {
    const channels = { 0: [monitor], 1: [] };
    expect(findAddressCollisions([sensor, mux([1], channels)]).collisions).toEqual([]);
    expect(findAddressCollisions([sensor, mux([0], channels)]).collisions).toEqual([
      { address: sharedAddress, devices: [sensor.id, monitor.id] },
    ]);
  });

  it("compares simultaneously selected channels and includes the mux itself", () => {
    const downstreamMuxAddress = { id: "second-mux", circuit: muxCircuit };
    const channels = { 0: [sensor], 1: [monitor, downstreamMuxAddress] };
    expect(findAddressCollisions([mux([0], channels)]).collisions).toEqual([]);
    expect(findAddressCollisions([mux([0, 1, 0], channels)]).collisions).toEqual([
      { address: muxAddress, devices: ["mux", downstreamMuxAddress.id] },
      { address: sharedAddress, devices: [sensor.id, monitor.id] },
    ]);
  });

  it("reports unresolved devices only when they are reachable", () => {
    const open = tmp();
    tie(open, "ADD0", null);
    const channels = { 0: [{ id: "open", circuit: open }] };
    expect(findAddressCollisions([mux([], channels)]).errors).toEqual([]);
    expect(findAddressCollisions([mux([0], channels)]).errors).toEqual([
      { device: "open", error: expect.stringContaining("ADD0 floating") },
    ]);
  });
});
