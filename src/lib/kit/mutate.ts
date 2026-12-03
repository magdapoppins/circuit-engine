// Deliberate breakages of a passing kit. The first five are the demo's "break it" buttons: each must flip the
// run to not proven with a readable reason. The probes measure which other wrong circuits the gate notices.
import type { LibraryFile } from "../driver/generate";
import { hex } from "../driver/spec";
import { GND, RAIL, SCL, SDA, fmtValue, selectedRow, withNets, type Circuit } from "./circuit";
import type { Level, PinFact } from "./facts";

export const BREAKS = ["no-pullups", "flip-strap", "swap-bus", "driver-address", "rail-5v"] as const;
export const PROBES = ["cap-value", "pullup-10k", "pin-numbers", "spare-pin-grounded"] as const;
export type Mutation = (typeof BREAKS)[number] | (typeof PROBES)[number];
export const MUTATIONS: readonly Mutation[] = [...BREAKS, ...PROBES];

export const MUTATION_LABEL: Record<Mutation, string> = {
  "no-pullups": "remove the pull-up resistors",
  "flip-strap": "flip one address strap (driver keeps the old address)",
  "swap-bus": "swap SDA and SCL at the part",
  "driver-address": "change the driver's address constant",
  "rail-5v": "power the circuit from 5 V",
  "cap-value": "decoupling capacitor 1000x too small",
  "pullup-10k": "pull-ups changed to 10 kOhm",
  "pin-numbers": "SDA and SCL pin numbers exchanged (wrong footprint)",
  "spare-pin-grounded": "a pin the minimal circuit leaves alone shorted to ground",
};

export interface Mutated {
  circuit: Circuit;
  files: LibraryFile[];
  /** What was changed, in words; null = the mutation does not apply to this part. */
  applied: string | null;
  driver_changed: boolean;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const levelNet = (level: Level): string | null => ({ GND, SUPPLY: RAIL, SDA, SCL, OPEN: null })[level];

/** Every "…addr… 0x48" in the driver becomes the new address. Returns null when nothing matched. */
export function changeDriverAddress(files: LibraryFile[], from: number, to: number): LibraryFile[] | null {
  let hits = 0;
  const literal = new RegExp(`\\b0[xX]0*${from.toString(16)}\\b`, "gi");
  const next = files.map((file) => {
    if (!/\.(h|cpp|ino)$/.test(file.path)) return file;
    const content = file.content
      .split("\n")
      .map((line) => {
        const code = line.split("//")[0];
        if (!/addr/i.test(code) || !literal.test(code)) return line;
        literal.lastIndex = 0;
        hits++;
        return line.replace(literal, hex(to));
      })
      .join("\n");
    return { ...file, content };
  });
  return hits ? next : null;
}

export function applyMutation(mutation: Mutation, base: Circuit, files: LibraryFile[]): Mutated {
  const circuit = clone(base) as Circuit & { datasheet: { pins?: Pick<PinFact, "role" | "number">[] } };
  const same = (applied: string | null): Mutated => ({ circuit: withNets(circuit), files, applied, driver_changed: false });
  const pins = circuit.part.pins;
  const table = circuit.datasheet.address_table;
  const current = selectedRow(circuit);

  switch (mutation) {
    case "no-pullups": {
      const pullups = circuit.passives.filter((p) => p.purpose === "pullup");
      if (!pullups.length) return same(null);
      circuit.passives = circuit.passives.filter((p) => p.purpose !== "pullup");
      return same(`removed ${pullups.map((p) => `${p.ref} (${fmtValue(p.value, "Ω")})`).join(" and ")}`);
    }
    case "flip-strap": {
      if (!current) return same(null);
      const strapPins = circuit.datasheet.address_pins;
      if (!strapPins.length) {
        const other = table.find((row) => row.address !== current.address && row.variant);
        if (!other) return same(null);
        circuit.part.variant = other.variant;
        return same(`fitted variant ${other.variant} (${hex(other.address)}) instead of ${current.variant} (${hex(current.address)})`);
      }
      const differing = (row: (typeof table)[number]) => strapPins.filter((pin) => row.straps[pin] !== current.straps[pin]);
      const candidates = table.filter((row) => row.address !== current.address && differing(row).length === 1);
      const rank = (row: (typeof table)[number]) => (["GND", "SUPPLY"].includes(row.straps[differing(row)[0]]) ? 0 : 1);
      const other = candidates.sort((a, b) => rank(a) - rank(b))[0];
      if (!other) return same(null);
      const pinName = differing(other)[0];
      const pin = pins.find((p) => p.name === pinName);
      if (!pin) return same(null);
      const level = other.straps[pinName];
      pin.net = levelNet(level);
      pin.no_connect = level === "OPEN";
      return same(`${pinName} moved from ${current.straps[pinName]} to ${level}: the datasheet's table gives ${hex(other.address)} instead of ${hex(current.address)}`);
    }
    case "swap-bus": {
      const sda = pins.find((p) => p.role === "i2c_sda");
      const scl = pins.find((p) => p.role === "i2c_scl");
      if (!sda || !scl) return same(null);
      [sda.net, scl.net] = [scl.net, sda.net];
      return same(`pin ${sda.number} ${sda.name} now on net ${sda.net}, pin ${scl.number} ${scl.name} on net ${scl.net}`);
    }
    case "driver-address": {
      if (!current) return same(null);
      const other = table.find((row) => row.address !== current.address)?.address ?? (current.address === 0x77 ? 0x76 : current.address + 1);
      const changed = changeDriverAddress(files, current.address, other);
      if (!changed) return same(null);
      return { circuit: withNets(circuit), files: changed, applied: `driver address constant changed from ${hex(current.address)} to ${hex(other)}; circuit untouched`, driver_changed: true };
    }
    case "rail-5v": {
      circuit.mcu.rail.voltage = 5;
      return same("the rail feeding the part and the pull-ups is 5 V instead of 3.3 V");
    }
    case "cap-value": {
      const cap = circuit.passives.find((p) => p.purpose === "decoupling");
      if (!cap) return same(null);
      const before = cap.value;
      cap.value = before / 1000;
      return same(`${cap.ref} is ${fmtValue(cap.value, "F")} instead of ${fmtValue(before, "F")}`);
    }
    case "pullup-10k": {
      const pullups = circuit.passives.filter((p) => p.purpose === "pullup");
      if (!pullups.length || pullups.every((p) => p.value === 10_000)) return same(null);
      const before = pullups[0].value;
      for (const p of pullups) p.value = 10_000;
      return same(`pull-ups are 10 kΩ instead of ${fmtValue(before, "Ω")}`);
    }
    case "pin-numbers": {
      const sda = pins.find((p) => p.role === "i2c_sda");
      const scl = pins.find((p) => p.role === "i2c_scl");
      if (!sda?.number || !scl?.number || sda.number === scl.number) return same(null);
      // buildCircuit derives the unmodified pins directly from its datasheet pin table.
      // Keep that reference before exchanging the package numbers on the drawn circuit.
      circuit.datasheet.pins ??= [sda, scl].map(({ role, number }) => ({ role, number }));
      [sda.number, scl.number] = [scl.number, sda.number];
      return same(`the part's SDA is drawn as pin ${sda.number} and SCL as pin ${scl.number}: the opposite of the datasheet's pin table`);
    }
    case "spare-pin-grounded": {
      const straps = circuit.datasheet.address_pins;
      const spare = pins.find((p) => p.role === "other" && p.net !== GND && !straps.includes(p.name));
      if (!spare) return same(null);
      const before = spare.net ?? "not connected";
      spare.net = GND;
      spare.no_connect = false;
      return same(`pin ${spare.number} ${spare.name} (was ${before}) tied to ground`);
    }
  }
}
