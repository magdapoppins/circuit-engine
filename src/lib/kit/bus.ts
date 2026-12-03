// The simulated I2C bus, configured FROM THE CIRCUIT. The sensor model answers only at the address the
// circuit's straps select (datasheet address table), only when it is powered inside its supply range, both
// lines have a pull-up, SDA/SCL reach the right pins, and the firmware opens the bus on the GPIOs the circuit
// wires. Anything else: every address is NACKed.
import type { LibraryFile } from "../driver/generate";
import { hex, type Spec } from "../driver/spec";
import { describeStraps, selectedRow, type Circuit } from "./circuit";

export interface Firmware {
  /** GPIOs the example sketch opens the bus on; null = could not be read from the sketch. */
  sda_gpio: number | null;
  scl_gpio: number | null;
  pins_from: string;
  /** The address the driver uses when the sketch gives none (static reading; the run records the real one). */
  address: number | null;
  address_from: string;
}

export interface BusFault {
  code: "supply" | "power-pin" | "pullup" | "swapped" | "not-wired" | "firmware-pins" | "strap" | "mcu-overvoltage";
  message: string;
}

export interface BusConfig {
  /** False = nothing on the bus acknowledges. */
  device_answers: boolean;
  /** The 7-bit address the device answers at; null when it does not answer. */
  address: number | null;
  /** The address the straps select, even when another fault keeps the device silent. */
  strap_address: number | null;
  straps: string;
  faults: BusFault[];
  firmware: Firmware;
}

const literal = (text: string): number | null => {
  const t = text.trim().replace(/[uUlL]+$/, "");
  if (/^0[xX][0-9a-fA-F]+$/.test(t)) return parseInt(t, 16);
  if (/^0[bB][01]+$/.test(t)) return parseInt(t.slice(2), 2);
  if (/^\d+$/.test(t)) return parseInt(t, 10);
  return null;
};

/** A literal, or a name the given sources define with #define / const / constexpr / enum-style "NAME = n". */
function resolve(expr: string, sources: string[], builtins: Record<string, number> = {}): number | null {
  let text = expr.trim().replace(/^\(\s*(?:uint8_t|int|byte)\s*\)\s*/, "");
  for (let depth = 0; depth < 4; depth++) {
    const value = literal(text);
    if (value !== null) return value;
    const name = /^(?:\w+::)?(\w+)$/.exec(text)?.[1];
    if (!name) return null;
    let next: string | null = null;
    for (const source of sources) {
      const define = new RegExp(`#\\s*define\\s+${name}\\s+\\(?\\s*([\\w]+)\\s*\\)?`).exec(source);
      const constant = new RegExp(`\\b${name}\\s*=\\s*([\\w]+)\\s*[;,}]`).exec(source);
      next = define?.[1] ?? constant?.[1] ?? null;
      if (next) break;
    }
    if (!next) return name in builtins ? builtins[name] : null;
    text = next;
  }
  return null;
}

const uncomment = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");

/** What the generated library and its example sketch actually use: the GPIOs and the address. */
export function firmwareUse(files: LibraryFile[]): Firmware {
  const get = (path: string) => uncomment(files.find((f) => f.path === path)?.content ?? "");
  const sketch = get("examples/Basic/Basic.ino");
  const header = get("DeviceX.h");
  const source = get("DeviceX.cpp");
  const all = [sketch, header, source];

  let sda_gpio: number | null = null;
  let scl_gpio: number | null = null;
  let pins_from = "the sketch never calls Wire.begin()";
  const wireBegin = /\bWire\s*\.\s*begin\s*\(([^)]*)\)/.exec(sketch);
  if (wireBegin) {
    const args = wireBegin[1].split(",").map((a) => a.trim()).filter(Boolean);
    if (args.length < 2) {
      [sda_gpio, scl_gpio, pins_from] = [21, 22, "Wire.begin() without pins: Arduino-ESP32 defaults GPIO21/GPIO22"];
    } else {
      sda_gpio = resolve(args[0], all, { SDA: 21 });
      scl_gpio = resolve(args[1], all, { SCL: 22 });
      pins_from = `Wire.begin(${args.slice(0, 2).join(", ")}) in the example sketch`;
    }
  }

  let address: number | null = null;
  let address_from = "no address found in the driver";
  const call = /\b\w+\s*\.\s*begin\s*\(\s*Wire\s*,\s*([^)]+)\)/.exec(sketch);
  const fallback = /\bbegin\s*\(\s*TwoWire\s*&\s*\w*\s*=\s*Wire\s*,\s*(?:const\s+)?\w+\s+\w+\s*=\s*([^)]+)\)/.exec(header);
  if (call) {
    address = resolve(call[1], all);
    address_from = "the address the example sketch passes to begin()";
  } else if (fallback) {
    address = resolve(fallback[1], all);
    address_from = "the default address of begin() in DeviceX.h";
  }
  return { sda_gpio, scl_gpio, pins_from, address, address_from };
}

/** The bus as this circuit builds it, seen from the firmware that will run on it. */
export function busFromCircuit(circuit: Circuit, spec: Pick<Spec, "supply">, firmware: Firmware): BusConfig {
  const faults: BusFault[] = [];
  const rail = circuit.mcu.rail;
  const pins = circuit.part.pins;
  const sdaPin = pins.find((pin) => pin.role === "i2c_sda");
  const sclPin = pins.find((pin) => pin.role === "i2c_scl");

  // Power: outside the supply range the part is not there.
  const ranges = circuit.datasheet.supply.length
    ? circuit.datasheet.supply.map((s) => ({ pin: s.pin, min: s.min_v, max: s.max_v }))
    : spec.supply.min_v !== null && spec.supply.max_v !== null
      ? [{ pin: "supply", min: spec.supply.min_v, max: spec.supply.max_v }]
      : [];
  for (const range of ranges) {
    if (rail.voltage > range.max) faults.push({ code: "supply", message: `the rail is ${rail.voltage} V; the datasheet allows ${range.min} to ${range.max} V on ${range.pin}. Above its maximum the part is treated as absent (a real one would be damaged)` });
    else if (rail.voltage < range.min) faults.push({ code: "supply", message: `the rail is ${rail.voltage} V; the datasheet needs at least ${range.min} V on ${range.pin}. The part does not start` });
  }
  if (rail.voltage > circuit.mcu.io_max_v) faults.push({ code: "mcu-overvoltage", message: `SDA and SCL are pulled up to ${rail.voltage} V; ESP32 pins take at most ${circuit.mcu.io_max_v} V. The bus is treated as dead` });
  for (const pin of pins.filter((p) => p.role === "supply" && p.net !== rail.net)) faults.push({ code: "power-pin", message: `supply pin ${pin.name} is not on the ${rail.net} rail: the part is unpowered` });
  for (const pin of pins.filter((p) => p.role === "ground" && p.net !== circuit.mcu.ground_net)) faults.push({ code: "power-pin", message: `ground pin ${pin.name} is not on ground: the part is unpowered` });

  // The two lines, from the ESP32 GPIO to the part's pin of the same function.
  const swapped = !!sdaPin && !!sclPin && sdaPin.net === circuit.mcu.scl.net && sclPin.net === circuit.mcu.sda.net;
  if (swapped) faults.push({ code: "swapped", message: `SDA and SCL are swapped: ESP32 SDA (GPIO${circuit.mcu.sda.gpio}) goes to the part's ${sclPin.name} pin and SCL (GPIO${circuit.mcu.scl.gpio}) to its ${sdaPin.name} pin. Nothing acknowledges` });
  else {
    for (const [line, pin, mcu] of [["SDA", sdaPin, circuit.mcu.sda], ["SCL", sclPin, circuit.mcu.scl]] as const) {
      if (!pin) faults.push({ code: "not-wired", message: `cannot judge ESP32 ${line} (GPIO${mcu.gpio}): no ${line} pin agreed from the datasheet` });
      else if (pin.net === null || pin.net !== mcu.net)
        faults.push({ code: "not-wired", message: `ESP32 ${line} (GPIO${mcu.gpio}) does not reach the part's ${line} pin` });
    }
  }

  // Open-drain lines need a resistor to a powered rail.
  if (circuit.datasheet.pullups_required !== false) {
    for (const [line, net] of [["SDA", circuit.mcu.sda.net], ["SCL", circuit.mcu.scl.net]] as const) {
      const has = circuit.passives.some((p) => p.kind === "resistor" && [p.a, p.b].includes(net) && [p.a, p.b].includes(rail.net));
      if (!has) faults.push({ code: "pullup", message: `${line} has no pull-up resistor to ${rail.net}: an open-drain line without one never goes high, so every address is NACKed` });
    }
  }

  // The firmware must open the bus on the GPIOs the circuit wires.
  if (firmware.sda_gpio === null || firmware.scl_gpio === null) faults.push({ code: "firmware-pins", message: `cannot tell which GPIOs the firmware opens the I2C bus on (${firmware.pins_from})` });
  else if (firmware.sda_gpio !== circuit.mcu.sda.gpio || firmware.scl_gpio !== circuit.mcu.scl.gpio) {
    const crossed = firmware.sda_gpio === circuit.mcu.scl.gpio && firmware.scl_gpio === circuit.mcu.sda.gpio;
    faults.push({
      code: "firmware-pins",
      message: `the firmware opens I2C on SDA=GPIO${firmware.sda_gpio}, SCL=GPIO${firmware.scl_gpio} (${firmware.pins_from}); the circuit wires SDA to GPIO${circuit.mcu.sda.gpio} and SCL to GPIO${circuit.mcu.scl.gpio}${crossed ? " (crossed)" : ""}`,
    });
  }

  // The address the straps select, per the datasheet's table.
  const row = selectedRow(circuit);
  const straps = describeStraps(circuit);
  if (!row && circuit.datasheet.address_cannot_judge) faults.push({ code: "strap", message: `cannot judge: ${circuit.datasheet.address_cannot_judge}` });
  else if (!row) faults.push({ code: "strap", message: `the address pins (${straps}) are not a combination the datasheet's address table lists: the address is undefined` });

  const answers = faults.length === 0 && row !== null;
  return { device_answers: answers, address: answers ? row.address : null, strap_address: row?.address ?? null, straps, faults, firmware };
}

/** An address no uint8_t can hold: the model sits where no firmware can reach it. */
export const NOWHERE = 0x100;

/** The spec the existing host gate builds its bus from, with the device placed where the circuit puts it. */
export function specOnBus(spec: Spec, bus: BusConfig): Spec {
  return { ...spec, i2c_addresses: [bus.device_answers && bus.address !== null ? bus.address : NOWHERE] };
}

/** One sentence for a failed first contact, from the bus configuration and the addresses the firmware tried. */
export function explainSilence(bus: BusConfig, tried: number[]): string {
  if (bus.faults.length) return bus.faults.map((f) => f.message).join("; ");
  const list = tried.map((a) => hex(a)).join(", ");
  if (bus.address !== null && tried.length && !tried.includes(bus.address))
    return `the firmware talks to ${list}; on this circuit ${bus.straps} selects ${hex(bus.address)}, so nothing acknowledged`;
  if (!tried.length) return "the firmware made no I2C transaction at all";
  return `the device at ${bus.address !== null ? hex(bus.address) : "no address"} did not give the firmware a valid answer`;
}
