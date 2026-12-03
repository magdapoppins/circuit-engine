// What the customer's netlist says about the I2C part(s) and the ESP32 they hang on, against the stored
// datasheet facts. Static: nothing runs here. The firmware run (firmware.ts) is configured from this view.
import { hex } from "../driver/spec";
import { normPin, type AddressRow, type Level, type PinFact } from "../kit/facts";
import type { FactsLookup, PartFacts } from "./facts";
import { gpioOf, IO_MAX_V, looksLikeEsp32, moduleFor, SUPPORTED_MODULES, type McuModule } from "./mcu";
import { passives, pinsOf, shortNet, type Net, type Netlist, type Node, type Passive } from "./netlist";

export type Severity = "error" | "warning" | "info";

export interface Evidence {
  refs: string[];
  /** "U3.4 (ADD0)". */
  pins: string[];
  nets: string[];
}

export interface Finding {
  id: string;
  severity: Severity;
  /** One plain sentence (or two). */
  what: string;
  netlist_evidence: Evidence;
  /** "file:line" in the customer's firmware. */
  firmware_evidence: string[];
  datasheet: { url: string; page?: number } | null;
  fix: string;
}

export interface Rail {
  net: string;
  /** null = no voltage could be inferred. */
  volts: number | null;
  from: string;
}

export interface PullUp {
  ref: string;
  ohm: number | null;
  text: string;
  rail: string;
  volts: number | null;
}

export interface PinAt {
  pin: string;
  name: string;
  net: string;
}

export interface PartBoard {
  ref: string;
  /** As the customer mapped it, and the stored kit it was matched to. */
  mpn: string;
  facts_mpn: string;
  datasheet_url: string;
  sda: PinAt | null;
  scl: PinAt | null;
  /** The MCU GPIO the part's SDA / SCL pin lands on; null when it reaches no MCU pin. */
  sda_gpio: number | null;
  scl_gpio: number | null;
  straps: { pin: string; level: Level | "UNKNOWN"; net: string; via: string | null }[];
  strap_text: string;
  /** The address the straps select per the datasheet's table; null when undefined or unknown. */
  address: number | null;
  pullups: { sda: PullUp[]; scl: PullUp[] };
  supply: (Rail & { pin: string })[];
  decoupling: { ref: string; farad: number | null; text: string }[];
  /** Why the part cannot answer on this board, from the netlist alone. Empty = it can. */
  silent: string[];
}

export interface BoardView {
  mcu: { ref: string; module: McuModule; value: string; supply: (Rail & { pin: string })[] } | null;
  parts: PartBoard[];
  findings: Finding[];
  /** What is missing to judge at all. Any entry makes the verdict "cannot_judge". */
  cannot_judge: string[];
}

export interface Mapping {
  ref: string;
  mpn: string;
}

const GROUND = /^(GND[AD]?|[AD]GND|VSS|0V|GROUND)$/i;
const isGround = (net: string) => GROUND.test(shortNet(net));
const pinLabel = (ref: string, node: Pick<Node, "pin" | "name">) => `${ref}.${node.pin}${node.name ? ` (${node.name})` : ""}`;
const ohms = (value: number) => (value >= 1e6 ? `${+(value / 1e6).toPrecision(3)} MΩ` : value >= 1000 ? `${+(value / 1000).toPrecision(3)} kΩ` : `${+value.toPrecision(3)} Ω`);
const farads = (value: number) => (value >= 1e-6 ? `${+(value * 1e6).toPrecision(3)} µF` : value >= 1e-9 ? `${+(value * 1e9).toPrecision(3)} nF` : `${+(value * 1e12).toPrecision(3)} pF`);
const levelWord: Record<Level | "UNKNOWN", string> = { GND: "GND", SUPPLY: "the supply", SDA: "SDA", SCL: "SCL", OPEN: "nothing (floating)", UNKNOWN: "something we cannot classify" };

/** I2C-bus specification UM10204 rev. 7, section 7.1: a pull-up must not make the 3 mA sink exceed VOL 0.4 V. */
const I2C_SPEC = "https://www.nxp.com/docs/en/user-guide/UM10204.pdf";

/**
 * The voltage of a net, when the netlist lets us infer one: a fixed regulator's output pin sits on it, or its
 * name says so ("+3V3", "5V", "VBUS"). Always says which of the two it was.
 */
export function railOf(netlist: Netlist, netName: string): Rail {
  const net = netlist.nets.find((candidate) => candidate.name === netName);
  if (isGround(netName)) return { net: netName, volts: 0, from: "ground" };
  for (const node of net?.nodes ?? []) {
    if (!/^(V?OUT(PUT)?|VO)$/i.test(node.name)) continue;
    const component = netlist.components.get(node.ref);
    const text = `${component?.value ?? ""} ${component?.part ?? ""}`;
    const match = /[-_ ](\d)[.V](\d)(?!\d)/i.exec(text) ?? /[-_ ](\d)\.?(0)?V(?![0-9A-Z])/i.exec(text);
    if (component && match) return { net: netName, volts: Number(`${match[1]}.${match[2] ?? 0}`), from: `the output of regulator ${node.ref} (${component.value})` };
  }
  const name = shortNet(netName).toUpperCase();
  const split = /(?:^|[^0-9A-Z])\+?(\d{1,2})V(\d)?(?![0-9])/.exec(name) ?? /^\+?(\d{1,2})V(\d)?$/.exec(name);
  if (split) return { net: netName, volts: Number(`${split[1]}.${split[2] ?? 0}`), from: `the net name "${shortNet(netName)}"` };
  const dotted = /(\d{1,2}\.\d)V/.exec(name);
  if (dotted) return { net: netName, volts: Number(dotted[1]), from: `the net name "${shortNet(netName)}"` };
  if (/^V?(BUS|USB)$/.test(name)) return { net: netName, volts: 5, from: `the net name "${shortNet(netName)}" (USB bus voltage)` };
  return { net: netName, volts: null, from: "no voltage can be inferred for this net" };
}

function findMcu(netlist: Netlist, wanted: string | undefined): { mcu: BoardView["mcu"]; missing: string | null } {
  const names = (ref: string) => {
    const c = netlist.components.get(ref);
    return c ? [c.part, c.value, c.fields.MPN ?? ""] : [];
  };
  if (wanted) {
    const component = netlist.components.get(wanted);
    if (!component) return { mcu: null, missing: `the netlist has no component ${wanted} (given as the MCU)` };
    const found = moduleFor(...names(wanted));
    if (!found) return { mcu: null, missing: `${wanted} (${component.value || component.part}) is not an MCU module we hold pin facts for. Supported: ${SUPPORTED_MODULES.join(", ")}` };
    return { mcu: { ref: wanted, module: found, value: component.value, supply: [] }, missing: null };
  }
  const known = [...netlist.components.keys()].filter((ref) => moduleFor(...names(ref)));
  if (known.length === 1) return { mcu: { ref: known[0], module: moduleFor(...names(known[0]))!, value: netlist.components.get(known[0])!.value, supply: [] }, missing: null };
  if (known.length > 1) return { mcu: null, missing: `the netlist has ${known.length} ESP32 modules (${known.join(", ")}): say which with --mcu` };
  const other = [...netlist.components.values()].find((c) => looksLikeEsp32(c.part, c.value, c.fields.MPN ?? ""));
  return {
    mcu: null,
    missing: other
      ? `${other.ref} (${other.value || other.part}) is an ESP32 we hold no pin facts for. Supported: ${SUPPORTED_MODULES.join(", ")}`
      : `no supported MCU found in the netlist. Supported: ${SUPPORTED_MODULES.join(", ")}`,
  };
}

/** The symbol pin(s) of a part that carry a datasheet pin: by name; for power and bus pins also by their usual aliases. */
function nodesFor(pins: { node: Node; net: Net }[], fact: PinFact): { node: Node; net: Net }[] {
  const byName = pins.filter((p) => normPin(p.node.name) === normPin(fact.name));
  if (byName.length) return byName;
  const alias: Partial<Record<PinFact["role"], RegExp>> = {
    supply: /^(VDD|VCC|V\+|VS|VIN|VDDIO)$/,
    ground: /^(GND|VSS|AGND|DGND|EP|PAD)$/,
    i2c_sda: /(^|[^A-Z])SDA([^A-Z]|$)/,
    i2c_scl: /(^|[^A-Z])SCLK?([^A-Z]|$)/,
  };
  const pattern = alias[fact.role];
  return pattern ? pins.filter((p) => pattern.test(p.node.name.toUpperCase())) : [];
}

interface Context {
  netlist: Netlist;
  passives: Passive[];
  findings: Finding[];
  cannot: string[];
}

const netByName = (ctx: Context, name: string) => ctx.netlist.nets.find((net) => net.name === name);

function analysePart(ctx: Context, mapping: Mapping, facts: PartFacts, mcu: NonNullable<BoardView["mcu"]>): PartBoard | null {
  const { netlist } = ctx;
  const ref = mapping.ref;
  const sheet = { url: facts.circuit.source_url || facts.spec.datasheet_url };
  const pins = pinsOf(netlist, ref);
  const at = (p: { node: Node; net: Net }): PinAt => ({ pin: p.node.pin, name: p.node.name, net: p.net.name });
  const one = (role: PinFact["role"]) => {
    const fact = facts.circuit.pins.find((pin) => pin.role === role);
    return fact ? (nodesFor(pins, fact)[0] ?? null) : null;
  };
  const sdaPin = one("i2c_sda");
  const sclPin = one("i2c_scl");
  if (!sdaPin || !sclPin) {
    ctx.cannot.push(`the SDA and SCL pins of ${facts.mpn} were not found on ${ref} by pin name (its pins in the netlist: ${pins.map((p) => p.node.name || p.node.pin).join(", ") || "none"})`);
    return null;
  }
  const part: PartBoard = {
    ref, mpn: mapping.mpn, facts_mpn: facts.mpn, datasheet_url: sheet.url,
    sda: at(sdaPin), scl: at(sclPin), sda_gpio: null, scl_gpio: null,
    straps: [], strap_text: "", address: null, pullups: { sda: [], scl: [] }, supply: [], decoupling: [], silent: [],
  };
  const ev = (nodes: { node: Node; net: Net }[], extraRefs: string[] = [], extraNets: string[] = []): Evidence => ({
    refs: [...new Set([ref, ...extraRefs])],
    pins: nodes.map((p) => pinLabel(ref, p.node)),
    nets: [...new Set([...nodes.map((p) => shortNet(p.net.name)), ...extraNets.map(shortNet)])],
  });

  // ---- power ----
  const supplyFacts = facts.circuit.pins.filter((pin) => pin.role === "supply");
  let supplyNet: string | null = null;
  for (const fact of supplyFacts) {
    for (const p of nodesFor(pins, fact)) {
      const rail = railOf(netlist, p.net.name);
      part.supply.push({ pin: fact.name, ...rail });
      supplyNet ??= p.net.name;
      const range = facts.circuit.supply.find((s) => normPin(s.pin) === normPin(fact.name)) ?? facts.circuit.supply[0] ?? null;
      const min = range?.min_v ?? facts.spec.supply.min_v;
      const max = range?.max_v ?? facts.spec.supply.max_v;
      const absMax = range?.abs_max_v ?? null;
      if (p.net.nodes.length === 1 || isGround(p.net.name)) {
        const why = isGround(p.net.name) ? "on ground" : "connected to nothing";
        part.silent.push(`supply pin ${fact.name} is ${why}`);
        ctx.findings.push({ id: "supply_unconnected", severity: "error", what: `Supply pin ${fact.name} of ${ref} is ${why}: the part is unpowered.`, netlist_evidence: ev([p]), firmware_evidence: [], datasheet: sheet, fix: `Connect ${pinLabel(ref, p.node)} to a rail between ${min} and ${max} V.` });
      } else if (rail.volts === null) {
        ctx.findings.push({ id: "rail_unknown", severity: "info", what: `${ref} is powered from net ${shortNet(p.net.name)}; ${rail.from}, so the supply range (${min} to ${max} V) was not checked.`, netlist_evidence: ev([p]), firmware_evidence: [], datasheet: sheet, fix: "Name the net after its voltage (for example +3V3) or feed it from a fixed regulator the netlist shows." });
      } else if (max !== null && min !== null && (rail.volts > max || rail.volts < min)) {
        const over = rail.volts > max;
        part.silent.push(`${fact.name} is on ${rail.volts} V, outside ${min} to ${max} V`);
        ctx.findings.push({
          id: "supply_out_of_range", severity: "error",
          what: `${ref} ${fact.name} is on net ${shortNet(p.net.name)}, ${rail.volts} V (inferred from ${rail.from}). The datasheet allows ${min} to ${max} V${over && absMax !== null ? ` (absolute maximum ${absMax} V)` : ""}.`,
          netlist_evidence: ev([p]), firmware_evidence: [], datasheet: sheet,
          fix: `Power ${pinLabel(ref, p.node)} from a rail between ${min} and ${max} V.`,
        });
      }
    }
  }
  if (supplyFacts.length && !part.supply.length) ctx.cannot.push(`the supply pin (${supplyFacts.map((p) => p.name).join(", ")}) of ${facts.mpn} was not found on ${ref} by pin name`);
  for (const fact of facts.circuit.pins.filter((pin) => pin.role === "ground" && !/pad|thermal/i.test(`${pin.name} ${pin.function}`))) {
    for (const p of nodesFor(pins, fact)) {
      if (isGround(p.net.name)) continue;
      part.silent.push(`ground pin ${fact.name} is not on ground`);
      ctx.findings.push({ id: "ground_unconnected", severity: "error", what: `Ground pin ${fact.name} of ${ref} is on net ${shortNet(p.net.name)}, not on ground: the part is unpowered.`, netlist_evidence: ev([p]), firmware_evidence: [], datasheet: sheet, fix: `Connect ${pinLabel(ref, p.node)} to GND.` });
    }
  }

  // ---- the two bus lines, to the MCU ----
  const mcuGpioOn = (net: Net): number | null => {
    for (const node of net.nodes) if (node.ref === mcu.ref) { const gpio = gpioOf(mcu.module, node.name); if (gpio !== null) return gpio; }
    return null;
  };
  part.sda_gpio = mcuGpioOn(sdaPin.net);
  part.scl_gpio = mcuGpioOn(sclPin.net);
  const passiveRefs = new Set(ctx.passives.map((p) => p.ref));
  for (const [line, p, gpio] of [["SDA", sdaPin, part.sda_gpio], ["SCL", sclPin, part.scl_gpio]] as const) {
    if (gpio !== null) continue;
    const others = p.net.nodes.filter((node) => node.ref !== ref && !passiveRefs.has(node.ref) && !/^(J|P|TP|CN|X)\d/i.test(node.ref));
    if (others.length) {
      ctx.cannot.push(`${line} of ${ref} reaches ${others.map((node) => `${node.ref} (${netlist.components.get(node.ref)?.value ?? "?"})`).join(", ")}, not a pin of ${mcu.ref} directly: level shifters, multiplexers and other masters are not modelled`);
    } else {
      part.silent.push(`${line} does not reach ${mcu.ref}`);
      ctx.findings.push({ id: "bus_not_connected", severity: "error", what: `${line} of ${ref} (net ${shortNet(p.net.name)}) does not reach any GPIO of ${mcu.ref}.`, netlist_evidence: ev([p], [mcu.ref]), firmware_evidence: [], datasheet: sheet, fix: `Route ${pinLabel(ref, p.node)} to the GPIO the firmware opens as ${line}.` });
    }
  }
  if (sdaPin.net.name === sclPin.net.name) {
    part.silent.push("SDA and SCL are on one net");
    ctx.findings.push({ id: "bus_shorted", severity: "error", what: `SDA and SCL of ${ref} are both on net ${shortNet(sdaPin.net.name)}.`, netlist_evidence: ev([sdaPin, sclPin]), firmware_evidence: [], datasheet: sheet, fix: "Give SDA and SCL separate nets." });
  }

  // ---- pull-ups, per line ----
  const positive = (net: string) => {
    const rail = railOf(netlist, net);
    return net === supplyNet || mcu.supply.some((s) => s.net === net) || (rail.volts !== null && rail.volts > 0) || /^(VCC|VDD|VBAT|VIN|VSYS)/i.test(shortNet(net));
  };
  const pullsOn = (net: string): PullUp[] =>
    ctx.passives
      .filter((r) => r.kind === "resistor" && (r.a === net) !== (r.b === net) && positive(r.a === net ? r.b : r.a))
      .map((r) => { const rail = r.a === net ? r.b : r.a; return { ref: r.ref, ohm: r.value, text: r.text, rail, volts: railOf(netlist, rail).volts }; });
  part.pullups = { sda: pullsOn(sdaPin.net.name), scl: pullsOn(sclPin.net.name) };
  const recommended = facts.circuit.pullup_ohm;
  const missing = ([["SDA", sdaPin, part.pullups.sda], ["SCL", sclPin, part.pullups.scl]] as const).filter(([, , list]) => !list.length);
  if (missing.length && facts.circuit.pullups_required !== false) {
    part.silent.push(`${missing.map(([line]) => line).join(" and ")} without a pull-up`);
    ctx.findings.push({
      id: "pullup_missing", severity: "error",
      what: `No pull-up resistor on ${missing.map(([line, p]) => `${line} (net ${shortNet(p.net.name)})`).join(" or ")}. The lines are open-drain${facts.circuit.pullups_required ? " and the datasheet asks for pull-ups" : ""}${recommended ? ` (${ohms(recommended)} recommended)` : ""}; the check treats a line without one as dead.`,
      netlist_evidence: ev(missing.map(([, p]) => p)), firmware_evidence: [], datasheet: sheet,
      fix: `Add a ${recommended ? ohms(recommended) : "2.2 to 10 kΩ"} resistor from ${missing.map(([line]) => line).join(" and from ")} to the 3.3 V rail.`,
    });
  }
  for (const [line, p, list] of [["SDA", sdaPin, part.pullups.sda], ["SCL", sclPin, part.pullups.scl]] as const) {
    const hot = list.filter((r) => r.volts !== null && r.volts > IO_MAX_V);
    if (hot.length) {
      part.silent.push(`${line} is pulled up to ${hot[0].volts} V`);
      ctx.findings.push({
        id: "pullup_rail_overvoltage", severity: "error",
        what: `${line} is pulled up to net ${shortNet(hot[0].rail)}, ${hot[0].volts} V, through ${hot.map((r) => r.ref).join(", ")}. ${mcu.module.label} pins take at most ${IO_MAX_V} V; the check treats this bus as dead.`,
        netlist_evidence: ev([p], hot.map((r) => r.ref), hot.map((r) => r.rail)), firmware_evidence: [], datasheet: { url: mcu.module.supply.source },
        fix: `Pull ${line} up to the ${mcu.module.label} 3.3 V rail instead.`,
      });
    }
    const known = list.filter((r) => r.ohm !== null);
    const volts = list.find((r) => r.volts !== null)?.volts ?? null;
    if (known.length && known.length === list.length && volts !== null) {
      const parallel = 1 / known.reduce((sum, r) => sum + 1 / r.ohm!, 0);
      const floor = (volts - 0.4) / 0.003;
      if (parallel < floor) {
        ctx.findings.push({
          id: "pullup_value", severity: "warning",
          what: `${line} is pulled up with ${ohms(parallel)} (${known.map((r) => `${r.ref} ${r.text}`).join(", ")}) to ${volts} V. Below ${ohms(floor)} a device must sink more than the 3 mA the I2C specification guarantees.`,
          netlist_evidence: ev([p], known.map((r) => r.ref)), firmware_evidence: [], datasheet: { url: I2C_SPEC },
          fix: `Use ${recommended ? ohms(recommended) : "2.2 to 10 kΩ"} on ${line}.`,
        });
      }
    }
  }

  // ---- decoupling on the supply net ----
  if (supplyNet) {
    part.decoupling = ctx.passives
      .filter((c) => c.kind === "capacitor" && ((c.a === supplyNet && isGround(c.b)) || (c.b === supplyNet && isGround(c.a))))
      .map((c) => ({ ref: c.ref, farad: c.value, text: c.text }));
    const want = facts.circuit.decoupling[0]?.farad ?? null;
    const supplyNode = pins.filter((p) => p.net.name === supplyNet).slice(0, 1);
    if (want !== null && !part.decoupling.length) {
      ctx.findings.push({
        id: "decoupling_missing", severity: "warning",
        what: `No capacitor between ${ref}'s supply net ${shortNet(supplyNet)} and ground. The datasheet recommends ${farads(want)} at the supply pin.`,
        netlist_evidence: ev(supplyNode), firmware_evidence: [], datasheet: sheet,
        fix: `Add ${farads(want)} from ${shortNet(supplyNet)} to GND, placed at ${ref}.`,
      });
    } else if (want !== null && !part.decoupling.some((c) => c.farad !== null && c.farad >= want * 0.5)) {
      ctx.findings.push({
        id: "decoupling_value", severity: "warning",
        what: `The capacitors on ${ref}'s supply net ${shortNet(supplyNet)} (${part.decoupling.map((c) => `${c.ref} ${c.text}`).join(", ")}) are all smaller than the ${farads(want)} the datasheet recommends.`,
        netlist_evidence: ev(supplyNode, part.decoupling.map((c) => c.ref)), firmware_evidence: [], datasheet: sheet,
        fix: `Use ${farads(want)} from ${shortNet(supplyNet)} to GND, placed at ${ref}.`,
      });
    }
  }

  // ---- the address the straps select ----
  const levelOf = (net: Net, depth = 0): { level: Level | "UNKNOWN"; via: string | null } => {
    if (isGround(net.name)) return { level: "GND", via: null };
    if (net.name === supplyNet) return { level: "SUPPLY", via: null };
    if (net.name === sdaPin.net.name) return { level: "SDA", via: null };
    if (net.name === sclPin.net.name) return { level: "SCL", via: null };
    if (net.nodes.length === 1) return { level: "OPEN", via: null };
    const rail = railOf(netlist, net.name);
    if (rail.volts !== null && rail.volts > 0) return { level: "SUPPLY", via: `net ${shortNet(net.name)} (${rail.volts} V, not the part's own supply net)` };
    const resistors = ctx.passives.filter((r) => r.kind === "resistor" && (r.a === net.name || r.b === net.name));
    if (depth === 0 && net.nodes.length === 2 && resistors.length === 1) {
      const far = netByName(ctx, resistors[0].a === net.name ? resistors[0].b : resistors[0].a);
      const beyond = far ? levelOf(far, 1) : { level: "UNKNOWN" as const, via: null };
      return { level: beyond.level, via: `through ${resistors[0].ref} (${resistors[0].text})` };
    }
    return { level: "UNKNOWN", via: null };
  };
  const strapNodes: { node: Node; net: Net }[] = [];
  for (const name of facts.circuit.address_pins) {
    const fact = facts.circuit.pins.find((pin) => normPin(pin.name) === normPin(name)) ?? { number: "", name, role: "address" as const, tie: "ground" as const, function: "" };
    const p = nodesFor(pins, fact)[0];
    if (!p) {
      ctx.cannot.push(`address pin ${name} of ${facts.mpn} was not found on ${ref} by pin name`);
      continue;
    }
    strapNodes.push(p);
    part.straps.push({ pin: name, net: p.net.name, ...levelOf(p.net) });
  }
  part.strap_text = part.straps.map((s) => `${s.pin} is on ${s.level === "GND" || s.level === "OPEN" || s.level === "UNKNOWN" ? levelWord[s.level] : shortNet(s.net)}${s.via ? ` ${s.via}` : ""}`).join(", ");
  const rows = facts.circuit.address_table;
  const strapped = rows.filter((row) => Object.keys(row.straps).length > 0);
  let row: AddressRow | null = null;
  if (part.straps.some((s) => s.level === "UNKNOWN")) {
    const s = part.straps.find((x) => x.level === "UNKNOWN")!;
    ctx.cannot.push(`address pin ${s.pin} of ${ref} is on net ${shortNet(s.net)}, which is none of GND, the supply, SDA, SCL or open: the address cannot be derived`);
  } else if (part.straps.length && strapped.length) {
    row = strapped.find((candidate) => part.straps.every((s) => Object.entries(candidate.straps).some(([pin, level]) => normPin(pin) === normPin(s.pin) && level === s.level))) ?? null;
    if (!row) {
      part.silent.push(`the address is undefined (${part.strap_text})`);
      const listed = [...new Set(strapped.flatMap((candidate) => Object.values(candidate.straps)))].map((level) => levelWord[level]).join(", ");
      ctx.findings.push({
        id: "address_undefined", severity: "error",
        what: `On this board ${part.strap_text}. The datasheet's address table lists only ${listed}: the address is undefined.`,
        netlist_evidence: ev(strapNodes), firmware_evidence: [], datasheet: sheet,
        fix: `Tie ${part.straps.map((s) => s.pin).join(", ")} to one of the listed levels (${strapped.map((candidate) => `${Object.values(candidate.straps).map((level) => levelWord[level]).join("+")} = ${hex(candidate.address)}`).join(", ")}).`,
      });
    }
  } else {
    const fixed = rows.filter((candidate) => Object.keys(candidate.straps).length === 0);
    const label = `${mapping.mpn} ${netlist.components.get(ref)?.value ?? ""} ${netlist.components.get(ref)?.fields.MPN ?? ""}`.toUpperCase().replace(/[^A-Z0-9 ]/g, "");
    const byVariant = fixed.filter((candidate) => candidate.variant && label.includes(candidate.variant.toUpperCase().replace(/[^A-Z0-9]/g, "")));
    const addresses = [...new Set((byVariant.length ? byVariant : fixed).map((candidate) => candidate.address))];
    const fromSpec = addresses.length ? addresses : facts.spec.i2c_addresses;
    if (fromSpec.length === 1) row = { address: fromSpec[0], straps: {}, variant: null };
    else ctx.cannot.push(`${facts.mpn} answers at ${fromSpec.map((a) => hex(a)).join(" or ")} depending on the ordering code, and ${ref} does not say which: map it with the full part number`);
    part.strap_text ||= "the address is fixed";
  }
  part.address = row?.address ?? null;
  return part;
}

/** Everything the netlist says about the mapped parts. `factsFor` looks a part number up in the stored kits. */
export function analyseBoard(netlist: Netlist, mappings: Mapping[], mcuRef: string | undefined, factsFor: (mpn: string) => FactsLookup): BoardView {
  const ctx: Context = { netlist, passives: passives(netlist), findings: [], cannot: [] };
  const { mcu, missing } = findMcu(netlist, mcuRef);
  if (missing) ctx.cannot.push(missing);
  if (!mappings.length) ctx.cannot.push("no part was mapped: say which reference is which part number (U3=TMP117)");

  if (mcu) {
    for (const p of pinsOf(netlist, mcu.ref).filter((pin) => mcu.module.supply_pins.includes(pin.node.name))) {
      const rail = railOf(netlist, p.net.name);
      mcu.supply.push({ pin: p.node.name, ...rail });
      const { min_v, max_v, source } = mcu.module.supply;
      if (rail.volts !== null && (rail.volts > max_v || rail.volts < min_v)) {
        ctx.findings.push({
          id: "mcu_supply_out_of_range", severity: "error",
          what: `${mcu.ref} (${mcu.module.label}) supply pin ${p.node.name} is on net ${shortNet(p.net.name)}, ${rail.volts} V (inferred from ${rail.from}). The module allows ${min_v} to ${max_v} V.`,
          netlist_evidence: { refs: [mcu.ref], pins: [pinLabel(mcu.ref, p.node)], nets: [shortNet(p.net.name)] }, firmware_evidence: [], datasheet: { url: source },
          fix: `Power ${pinLabel(mcu.ref, p.node)} from the 3.3 V regulator output.`,
        });
      }
    }
  }

  const parts: PartBoard[] = [];
  for (const mapping of mappings) {
    if (!netlist.components.has(mapping.ref)) {
      ctx.cannot.push(`the netlist has no component ${mapping.ref}`);
      continue;
    }
    const found = factsFor(mapping.mpn);
    if (!found.ok) {
      ctx.cannot.push(found.missing);
      continue;
    }
    if (!mcu) continue;
    const part = analysePart(ctx, mapping, found.facts, mcu);
    if (part) parts.push(part);
  }

  if (mcu && parts.length) {
    const mcuDead = ctx.findings.some((f) => f.id === "mcu_supply_out_of_range");
    for (const part of parts) if (mcuDead) part.silent.push(`${mcu.ref} is outside its supply range`);
    const first = parts[0];
    if (parts.some((part) => part.sda!.net !== first.sda!.net || part.scl!.net !== first.scl!.net)) ctx.cannot.push("the mapped parts sit on different I2C buses: check one bus at a time");

    // Bus lines on strapping pins.
    for (const [line, gpio, pin] of [["SDA", first.sda_gpio, first.sda!], ["SCL", first.scl_gpio, first.scl!]] as const) {
      if (gpio === null || !(gpio in mcu.module.strapping)) continue;
      ctx.findings.push({
        id: "strapping_pin", severity: "warning",
        what: `${line} is on GPIO${gpio} of ${mcu.ref}. ${mcu.module.strapping[gpio]}; a pull-up or a device holding the line at reset can change how the module boots.`,
        netlist_evidence: { refs: [mcu.ref, first.ref], pins: [`${first.ref}.${pin.pin} (${pin.name})`], nets: [shortNet(pin.net)] }, firmware_evidence: [], datasheet: { url: mcu.module.strapping_source },
        fix: `Move ${line} to a GPIO that is not a strapping pin (${mcu.module.label} strapping pins: ${Object.keys(mcu.module.strapping).map((g) => `GPIO${g}`).join(", ")}).`,
      });
    }

    // Two devices that would answer at one address.
    const byAddress = new Map<number, PartBoard[]>();
    for (const part of parts) if (part.address !== null) byAddress.set(part.address, [...(byAddress.get(part.address) ?? []), part]);
    for (const [address, same] of byAddress) {
      if (same.length < 2) continue;
      for (const part of same) part.silent.push(`${same.map((p) => p.ref).join(" and ")} share address ${hex(address)}`);
      ctx.findings.push({
        id: "address_conflict", severity: "error",
        what: `${same.map((p) => p.ref).join(" and ")} would both answer at ${hex(address)} on the same bus (${same.map((p) => `${p.ref}: ${p.strap_text}`).join("; ")}).`,
        netlist_evidence: { refs: same.map((p) => p.ref), pins: [], nets: [shortNet(first.sda!.net), shortNet(first.scl!.net)] }, firmware_evidence: [], datasheet: { url: same[0].datasheet_url },
        fix: "Strap one of them to another address from the datasheet's table.",
      });
    }

    // Other chips on the same two nets that nobody mapped.
    const mapped = new Set([mcu.ref, ...parts.map((p) => p.ref), ...ctx.passives.map((p) => p.ref)]);
    const busNets = netlist.nets.filter((net) => net.name === first.sda!.net || net.name === first.scl!.net);
    const strangers = [...new Set(busNets.flatMap((net) => net.nodes.map((node) => node.ref)))].filter((r) => !mapped.has(r) && !/^(J|P|TP|CN|X)\d/i.test(r));
    if (strangers.length) {
      ctx.findings.push({
        id: "unmapped_device", severity: "info",
        what: `${strangers.map((r) => `${r} (${netlist.components.get(r)?.value ?? "?"})`).join(", ")} ${strangers.length > 1 ? "are" : "is"} also on the bus and was not checked.`,
        netlist_evidence: { refs: strangers, pins: [], nets: busNets.map((net) => shortNet(net.name)) }, firmware_evidence: [], datasheet: null,
        fix: "Map it too (--part REF=PARTNUMBER) to check for an address conflict.",
      });
    }
  }
  return { mcu, parts, findings: ctx.findings, cannot_judge: ctx.cannot };
}
