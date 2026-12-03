// MOCK: a hand-written TMP117-on-ESP32 circuit for mock mode, in the shape the screen draws (CircuitModel).
// The real screen builds the same shape from the circuit JSON the API returns.
import type { CircuitModel, Mutation } from "./kitTypes";

const FIRMWARE_ADDRESS = 0x48;

export function mockCircuit(mutate: Mutation | null): CircuitModel {
  const flipped = mutate === "flip-strap";
  const swapped = mutate === "swap-bus";
  return {
    mpn: "TMP117",
    pins: [
      { number: "1", name: "SCL", role: "i2c_scl", net: swapped ? "SDA" : "SCL" },
      { number: "2", name: "GND", role: "ground", net: "GND" },
      { number: "3", name: "ALERT", role: "other", net: null },
      { number: "4", name: "ADD0", role: "address", net: flipped ? "3V3" : "GND" },
      { number: "5", name: "V+", role: "supply", net: "3V3" },
      { number: "6", name: "SDA", role: "i2c_sda", net: swapped ? "SCL" : "SDA" },
    ],
    passives: [
      ...(mutate === "no-pullups"
        ? []
        : [
            { ref: "R1", purpose: "pullup" as const, value: 4700, a: "3V3", b: "SDA" },
            { ref: "R2", purpose: "pullup" as const, value: 4700, a: "3V3", b: "SCL" },
          ]),
      { ref: "C1", purpose: "decoupling", value: 1e-7, a: "3V3", b: "GND" },
    ],
    rail: { net: "3V3", voltage: 3.3 },
    ground: "GND",
    sda: { gpio: 21, net: "SDA" },
    scl: { gpio: 22, net: "SCL" },
    straps: [{ pin: "ADD0", level: flipped ? "SUPPLY" : "GND" }],
    address: flipped ? 0x49 : 0x48,
    firmware: { address: FIRMWARE_ADDRESS, straps: { ADD0: "GND" } },
  };
}

export const MOCK_ATO = `# MOCK: stands in for the generated atopile module
module TMP117_Module:
    power = new ElectricPower
    i2c = new I2C
    ic = new TMP117_IC
    power.hv ~ ic.V_P
    power.lv ~ ic.GND
    i2c.sda.line ~ ic.SDA
    i2c.scl.line ~ ic.SCL
    power.lv ~ ic.ADD0  # address strap: GND selects 0x48
`;
