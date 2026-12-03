// A KiCad netlist as `kicad-cli sch export netlist` writes it (S-expression, "kicadsexpr"): components and nets.
// Nothing here knows about I2C; board.ts asks the questions.

export type Sx = string | Sx[];

export { parseNetlist, parseSexpr } from "./netlist-reader.mjs";

export interface Component {
  ref: string;
  value: string;
  footprint: string;
  /** Library symbol name, e.g. "ESP32-C3-WROOM-02", "R", "C". */
  part: string;
  lib: string;
  description: string;
  /** Fields and properties by name (MPN, Datasheet ...). */
  fields: Record<string, string>;
}

export interface Node {
  ref: string;
  pin: string;
  /** Pin name from the symbol; "" when the symbol gives none (passives). */
  name: string;
  type: string;
}

export interface Net {
  name: string;
  nodes: Node[];
}

export interface Netlist {
  source: string;
  tool: string;
  components: Map<string, Component>;
  nets: Net[];
}

/** Sheet path off a net name: "/+3V3" -> "+3V3", "/power/VBUS" -> "VBUS". */
export const shortNet = (name: string) => name.replace(/^.*\//, "");

/** The net a pin sits on; null when the netlist does not list the pin at all. */
export function netOf(netlist: Netlist, ref: string, pin: string): Net | null {
  return netlist.nets.find((net) => net.nodes.some((node) => node.ref === ref && node.pin === pin)) ?? null;
}

export const pinsOf = (netlist: Netlist, ref: string): { node: Node; net: Net }[] =>
  netlist.nets.flatMap((net) => net.nodes.filter((node) => node.ref === ref).map((node) => ({ node, net })));

export type PassiveKind = "resistor" | "capacitor";

export interface Passive {
  ref: string;
  kind: PassiveKind;
  /** Ohm or farad; null when the value text is not a number ("DNP", "TBD"). */
  value: number | null;
  text: string;
  /** Names of the two nets. */
  a: string;
  b: string;
}

const MULT: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3, r: 1, R: 1, k: 1e3, K: 1e3, M: 1e6, G: 1e9 };

/** "4k7" -> 4700, "10k" -> 1e4, "100n" -> 1e-7, "0.1uF" -> 1e-7, "5k1" -> 5100, "47R" -> 47, "330" -> 330, "4.7 kΩ" -> 4700. */
export function parsePassiveValue(text: string, kind: PassiveKind): number | null {
  const t = text.trim().replace(/\s+/g, "").replace(/(Ω|ohms?|F)$/i, "");
  const infix = /^(\d+)([pnuµμmrRkKMG])(\d+)$/.exec(t);
  if (infix) return Number(`${infix[1]}.${infix[3]}`) * MULT[infix[2]];
  const plain = /^(\d+(?:\.\d+)?)([pnuµμmrRkKMG]?)$/.exec(t);
  if (!plain) return null;
  // A bare "m" on a resistor is milliohm, on a capacitor millifarad; both are what the letter says.
  const value = Number(plain[1]) * (plain[2] ? MULT[plain[2]] : 1);
  if (!(value > 0)) return null;
  // A capacitor without a prefix ("100") is not farads: refuse to guess.
  return kind === "capacitor" && !plain[2] ? null : value;
}

/** Two-pin resistors and capacitors, recognised by library symbol or reference letter. */
export function passives(netlist: Netlist): Passive[] {
  const out: Passive[] = [];
  for (const component of netlist.components.values()) {
    const symbol = component.part.toUpperCase();
    const kind: PassiveKind | null =
      /^R(_|$)/.test(symbol) || (!symbol && /^R\d/.test(component.ref)) ? "resistor" : /^C(_|$)/.test(symbol) || (!symbol && /^C\d/.test(component.ref)) ? "capacitor" : null;
    if (!kind) continue;
    const pins = pinsOf(netlist, component.ref);
    if (pins.length !== 2) continue;
    out.push({ ref: component.ref, kind, value: parsePassiveValue(component.value, kind), text: component.value, a: pins[0].net.name, b: pins[1].net.name });
  }
  return out;
}
