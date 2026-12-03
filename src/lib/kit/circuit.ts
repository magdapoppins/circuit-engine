// Circuit: our own JSON description of the typical application circuit of one I2C part on an ESP32.
// It is the single thing the checks, the emulated bus, the atopile text and the drawing are made from.
// The `datasheet` block is the reference (what the document says); everything else is the circuit as drawn,
// and is what a mutation changes.
import { hex, type Spec } from "../driver/spec";
import { resolveAddressRow } from "./address";
import { auditedDecoupling, auditedShunt, unusedPinEvidence } from "./audited-wiring";
import { normPin, type AddressRow, type CircuitFacts, type Level, type Role } from "./facts";

/** Arduino-ESP32 default I2C pins and the 3V3 rail of an ESP32 dev board. */
export const ESP32_SOURCE = "https://docs.espressif.com/projects/arduino-esp32/en/latest/api/i2c.html";
/** Pull-up limits: NXP UM10204 (I2C-bus specification) section 7.1. */
export const I2C_SOURCE = "https://www.nxp.com/docs/en/user-guide/UM10204.pdf";
export const ESP32_IO_MAX_V = 3.6;

export const RAIL = "3V3";
const RAIL_VOLTAGE = 3.3;
export const GND = "GND";
export const SDA = "SDA";
export const SCL = "SCL";

export interface CircuitPin {
  number: string;
  name: string;
  role: Role;
  function: string;
  /** Net the pin is on; null = not connected. */
  net: string | null;
  /** True when leaving the pin open is intended (and said so). */
  no_connect: boolean;
  why: string;
  source_url: string;
}

export interface Passive {
  ref: string;
  kind: "capacitor" | "resistor";
  purpose: "decoupling" | "pullup" | "shunt";
  /** Farad or ohm. */
  value: number;
  /** The two nets it sits between. */
  a: string;
  b: string;
  /** Decoupling: the supply pin it belongs to. */
  for_pin: string | null;
  /** "datasheet" = value read from the document; "i2c-default" = the document gives none, 4.7 kOhm used. */
  origin: "datasheet" | "i2c-default";
  source_url: string;
}

export interface Net {
  name: string;
  kind: "rail" | "ground" | "bus" | "signal";
  voltage: number | null;
  /** "U1.5 (V+)", "ESP32.GPIO21", "R1" ... */
  members: string[];
}

export interface Circuit {
  mpn: string;
  source_url: string;
  fetched_at: string;
  part: { ref: "U1"; mpn: string; package: string | null; variant: string | null; pins: CircuitPin[] };
  passives: Passive[];
  mcu: {
    module: "ESP32";
    rail: { net: string; voltage: number };
    ground_net: string;
    sda: { gpio: number; net: string };
    scl: { gpio: number; net: string };
    io_max_v: number;
    source_url: string;
  };
  /** Derived from the above by withNets(); never edited by hand. */
  nets: Net[];
  /** Derived: address pin -> what it is tied to. */
  straps: { pin: string; level: Level; source_url: string }[];
  /** What the datasheet says; the checks and the bus compare the circuit with this. */
  datasheet: {
    source_url: string;
    supply: CircuitFacts["supply"];
    pullups_required: boolean | null;
    pullup_ohm: number | null;
    address_pins: string[];
    address_table: AddressRow[];
    decoupling: CircuitFacts["decoupling"];
    /** No address table and no single stated address (fixedaddr.ts): the address cannot be judged. */
    address_cannot_judge?: string;
    /** What the page reader was asked about the application figure (figure.ts); absent when it was not read. */
    figure?: CircuitFacts["figure"];
    pin_count: number;
    disputed: string[];
  };
  notes: string[];
}

export const fmtValue = (value: number, unit: string) => {
  for (const [prefix, scale] of [["M", 1e6], ["k", 1e3], ["", 1], ["m", 1e-3], ["u", 1e-6], ["n", 1e-9], ["p", 1e-12]] as const)
    if (value >= scale * 0.999) return `${Number((value / scale).toPrecision(4))}${prefix}${unit}`;
  return `${value}${unit}`;
};

const levelNet = (level: Level): string | null => ({ GND, SUPPLY: RAIL, SDA, SCL, OPEN: null })[level];
const netLevel = (net: string | null, circuit: Pick<Circuit, "mcu">): Level | null =>
  net === null ? "OPEN" : net === circuit.mcu.ground_net ? "GND" : net === circuit.mcu.rail.net ? "SUPPLY" : net === circuit.mcu.sda.net ? "SDA" : net === circuit.mcu.scl.net ? "SCL" : null;

/** Address pin levels as the circuit ties them. A pin on some other net has no datasheet level: null. */
export function strapLevels(circuit: Circuit): Record<string, Level | null> {
  const levels: Record<string, Level | null> = {};
  for (const name of circuit.datasheet.address_pins) {
    const pin = circuit.part.pins.find((p) => normPin(p.name) === normPin(name));
    levels[name] = pin ? netLevel(pin.net, circuit) : null;
  }
  return levels;
}

/** The address-table row the circuit's straps (or, for a fixed-address part, its variant) select. */
export function selectedRow(circuit: Circuit): AddressRow | null {
  const result = resolveAddressRow(circuit);
  return "error" in result ? null : result.row;
}

export const describeStraps = (circuit: Circuit) =>
  circuit.datasheet.address_pins.length
    ? Object.entries(strapLevels(circuit)).map(([pin, level]) => `${pin} = ${level === "SUPPLY" ? circuit.mcu.rail.net : level === "OPEN" ? "floating" : (level ?? "an unlisted net")}`).join(", ")
    : circuit.part.variant
      ? `variant ${circuit.part.variant}`
      : "fixed address";

/** Recomputes the derived parts (nets, straps) after the circuit was built or changed. */
export function withNets(circuit: Circuit): Circuit {
  const nets = new Map<string, Net>();
  const add = (name: string, member: string) => {
    if (!nets.has(name)) {
      const kind: Net["kind"] = name === circuit.mcu.rail.net ? "rail" : name === circuit.mcu.ground_net ? "ground" : name === circuit.mcu.sda.net || name === circuit.mcu.scl.net ? "bus" : "signal";
      nets.set(name, { name, kind, voltage: kind === "rail" ? circuit.mcu.rail.voltage : kind === "ground" ? 0 : null, members: [] });
    }
    nets.get(name)!.members.push(member);
  };
  add(circuit.mcu.rail.net, "ESP32.3V3");
  add(circuit.mcu.ground_net, "ESP32.GND");
  add(circuit.mcu.sda.net, `ESP32.GPIO${circuit.mcu.sda.gpio} (SDA)`);
  add(circuit.mcu.scl.net, `ESP32.GPIO${circuit.mcu.scl.gpio} (SCL)`);
  for (const pin of circuit.part.pins) if (pin.net !== null) add(pin.net, `U1.${pin.number} (${pin.name})`);
  for (const passive of circuit.passives) {
    add(passive.a, passive.ref);
    add(passive.b, passive.ref);
  }
  const levels = strapLevels(circuit);
  return {
    ...circuit,
    nets: [...nets.values()],
    straps: circuit.datasheet.address_pins.map((pin) => ({ pin, level: levels[pin] ?? "OPEN", source_url: circuit.datasheet.source_url })),
  };
}

/**
 * The typical application circuit from the datasheet facts: supply and ground, a decoupling capacitor on every
 * supply pin the datasheet gives one for, pull-ups on SDA and SCL, address pins strapped for the address the
 * driver uses by default, on an ESP32 with the Arduino default I2C pins.
 */
export function buildCircuit(spec: Pick<Spec, "mpn" | "i2c_addresses">, facts: CircuitFacts): Circuit {
  const notes: string[] = [];
  const source_url = facts.source_url;
  const matchingPart = spec.mpn.trim().toUpperCase() === facts.mpn.trim().toUpperCase();
  const shunt = matchingPart ? auditedShunt(facts) : null;
  const decoupling = matchingPart ? auditedDecoupling(facts) : facts.decoupling;
  const wanted = spec.i2c_addresses[0];
  const table = facts.address_table;
  const row =
    table.find((r) => r.address === wanted) ??
    table.find((r) => Object.keys(r.straps).length && Object.values(r.straps).every((level) => level === "GND")) ??
    table[0] ??
    null;
  if (row && wanted !== undefined && row.address !== wanted) notes.push(`the driver's default address ${hex(wanted)} is not in the datasheet's address table; straps set for ${hex(row.address)}`);
  if (!row) notes.push("no address table was agreed from the datasheet: address pins are left as the pin table says");

  const pins: CircuitPin[] = facts.pins.map((pin) => {
    const base = { number: pin.number, name: pin.name, role: pin.role, function: pin.function, source_url };
    const strapName = facts.address_pins.find((name) => normPin(name) === normPin(pin.name));
    if (strapName && row && row.straps[strapName]) {
      const level = row.straps[strapName];
      return { ...base, net: levelNet(level), no_connect: level === "OPEN", why: `address strap: ${level} selects ${hex(row.address)} with the other address pins` };
    }
    if (pin.role === "supply") {
      const ranges = facts.supply.filter((supply) => normPin(supply.pin) === normPin(pin.name));
      if (ranges.length && ranges.every(({ min_v, max_v }) => RAIL_VOLTAGE < min_v || RAIL_VOLTAGE > max_v)) {
        const reason = `${pin.name} needs ${ranges.map(({ min_v, max_v }) => `${min_v}–${max_v} V`).join(" or ")}; this template only provides ${RAIL_VOLTAGE} V, so a separate supply is needed`;
        notes.push(reason);
        return { ...base, net: null, no_connect: false, why: reason };
      }
      return { ...base, net: RAIL, no_connect: false, why: "supply pin on the ESP32 3V3 rail" };
    }
    if (pin.role === "ground") return { ...base, net: GND, no_connect: false, why: "ground" };
    if (pin.role === "i2c_sda") return { ...base, net: SDA, no_connect: false, why: "I2C data" };
    if (pin.role === "i2c_scl") return { ...base, net: SCL, no_connect: false, why: "I2C clock" };
    if (pin.role === "no_connect") return { ...base, net: null, no_connect: true, why: "the datasheet marks this pin no-connect" };
    if (pin.tie === "supply") return { ...base, net: RAIL, no_connect: false, why: "tied high in the minimal circuit" };
    if (pin.tie === "ground") return { ...base, net: GND, no_connect: false, why: "tied low in the minimal circuit" };
    if (pin.tie === "open") return { ...base, net: null, no_connect: true, why: unusedPinEvidence(facts, pin) ?? "left open in the minimal circuit" };
    if (shunt && pin.number === shunt.supplySide) return { ...base, net: "SHUNT_LINE", no_connect: false, why: "shunt supply side (bring out to external source)" };
    if (shunt && (pin.number === shunt.loadSide || pin.number === shunt.busSense)) {
      return { ...base, net: "SHUNT_LOAD", no_connect: false, why: pin.number === shunt.busSense ? "measure bus voltage at shunt load side" : "shunt load side (bring out to external load)" };
    }
    const external = pin.name.trim().toUpperCase().replace(/\+$/, "_PLUS").replace(/[\p{Pd}−]$/u, "_MINUS");
    return { ...base, net: `EXT_${external.replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "")}`, no_connect: false, why: "brought out for the application (not needed for first contact)" };
  });

  const passives: Passive[] = [];
  decoupling.forEach((cap, index) => {
    const pin = pins.find((p) => normPin(p.name) === normPin(cap.pin));
    if (pin?.net === null) return; // A bypass cap for an unpowered rail must not be put on 3V3 instead.
    if (cap.source) notes.push(`decoupling at ${cap.pin}: ${cap.source}`);
    passives.push({ ref: `C${index + 1}`, kind: "capacitor", purpose: "decoupling", value: cap.farad, a: pin?.net ?? RAIL, b: GND, for_pin: pin?.name ?? cap.pin, origin: "datasheet", source_url });
  });
  if (facts.pullups_required !== false) {
    const value = facts.pullup_ohm ?? 4700;
    if (facts.pullup_source) notes.push(`pull-up value read from the ${facts.pullup_source}, not from the datasheet text`);
    if (facts.pullup_ohm === null) notes.push("the datasheet gives no pull-up value: 4.7 kOhm (inside the I2C specification's range) is used");
    [SDA, SCL].forEach((net, index) =>
      passives.push({
        ref: `R${index + 1}`, kind: "resistor", purpose: "pullup", value, a: RAIL, b: net, for_pin: null,
        origin: facts.pullup_ohm === null ? "i2c-default" : "datasheet", source_url: facts.pullup_ohm === null ? I2C_SOURCE : source_url,
      }),
    );
  }

  if (shunt) {
    notes.push(`shunt: ${fmtValue(shunt.ohm, "Ω")} from ${shunt.source}; external source and load not supplied; size for your application`);
    passives.push({ ref: "RSHUNT", kind: "resistor", purpose: "shunt", value: shunt.ohm, a: "SHUNT_LINE", b: "SHUNT_LOAD", for_pin: null, origin: "datasheet", source_url });
  }

  return withNets({
    mpn: spec.mpn,
    source_url,
    fetched_at: facts.fetched_at,
    part: { ref: "U1", mpn: spec.mpn, package: facts.package, variant: row && !Object.keys(row.straps).length ? row.variant : null, pins },
    passives,
    mcu: { module: "ESP32", rail: { net: RAIL, voltage: RAIL_VOLTAGE }, ground_net: GND, sda: { gpio: 21, net: SDA }, scl: { gpio: 22, net: SCL }, io_max_v: ESP32_IO_MAX_V, source_url: ESP32_SOURCE },
    nets: [],
    straps: [],
    datasheet: {
      source_url,
      supply: facts.supply,
      pullups_required: facts.pullups_required,
      pullup_ohm: facts.pullup_ohm,
      address_pins: facts.address_pins,
      address_table: facts.address_table,
      decoupling,
      ...(facts.figure ? { figure: facts.figure } : {}),
      ...(facts.address_cannot_judge ? { address_cannot_judge: facts.address_cannot_judge } : {}),
      pin_count: facts.pins.length,
      disputed: facts.disputed.map((d) => d.key),
    },
    notes,
  });
}

// ---------- atopile text (template generator ported from spikes/circuit/pipeline.py) ----------

const san = (text: string) => {
  const s = text.replace(/\+/g, "P").replace(/#/g, "_N").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "X";
  return /^\d/.test(s) ? `P${s}` : s;
};

/** The circuit as an atopile module plus an Example that puts it on an ESP32 interface stub. */
export function toAto(circuit: Circuit): string {
  const part = san(circuit.mpn);
  const signals = new Map<string, string>();
  for (const pin of circuit.part.pins) {
    let name = san(pin.name);
    if ([...signals.values()].includes(name)) name = `${name}_${san(pin.number)}`;
    signals.set(pin.number, name);
  }
  const extra = new Map<string, string>();
  const node = (net: string) => {
    if (net === circuit.mcu.rail.net) return "power.hv";
    if (net === circuit.mcu.ground_net) return "power.lv";
    if (net === circuit.mcu.sda.net) return "i2c.sda.line";
    if (net === circuit.mcu.scl.net) return "i2c.scl.line";
    if (!extra.has(net)) extra.set(net, `n_${san(net).toLowerCase()}`);
    return extra.get(net)!;
  };
  const wires: string[] = [];
  for (const pin of circuit.part.pins) {
    const signal = `ic.${signals.get(pin.number)}`;
    if (pin.net === null) wires.push(`    # pin ${pin.number} ${pin.name}: ${pin.no_connect ? "no-connect" : "NOT CONNECTED"} (${pin.why})`);
    else wires.push(`    ${node(pin.net)} ~ ${signal}  # ${pin.why}`);
  }
  const body: string[] = [];
  for (const passive of circuit.passives) {
    const ref = passive.ref.toLowerCase();
    const [cls, attr, unit, tolerance] = passive.kind === "capacitor" ? ["Capacitor", "capacitance", "F", 20] : ["Resistor", "resistance", "ohm", 5];
    body.push(
      `    # ${passive.ref}: ${passive.purpose}${passive.for_pin ? ` for ${passive.for_pin}` : ""} (${passive.origin === "datasheet" ? "datasheet value" : "I2C default, not from the datasheet"})`,
      `    ${ref} = new ${cls}`,
      `    ${ref}.${attr} = ${fmtValue(passive.value, unit)} +/- ${tolerance}%`,
      `    ${node(passive.a)} ~> ${ref} ~> ${node(passive.b)}`,
    );
  }
  const supply = circuit.datasheet.supply[0];
  const row = selectedRow(circuit);
  return [
    `# Generated from ${circuit.source_url}, fetched ${circuit.fetched_at}`,
    `# ${circuit.mpn}${circuit.part.package ? `, package ${circuit.part.package}` : ""}. Draft: not reviewed, no footprints. atopile language (MIT, github.com/atopile/atopile).`,
    `# I2C address as wired: ${row ? hex(row.address) : "none the datasheet lists"} (${describeStraps(circuit)})`,
    "import ElectricPower",
    "import Electrical",
    "import I2C",
    "import Resistor",
    "import Capacitor",
    "",
    `component ${part}_IC:`,
    ...circuit.part.pins.map((pin) => `    signal ${signals.get(pin.number)} ~ pin ${pin.number}  # ${pin.role}: ${pin.function.replace(/\s+/g, " ").slice(0, 70)}`),
    "",
    `module ${part}_Module:`,
    "    power = new ElectricPower",
    "    i2c = new I2C",
    `    ic = new ${part}_IC`,
    ...[...extra.values()].map((name) => `    ${name} = new Electrical`),
    ...wires,
    ...body,
    ...(supply ? [`    assert power.voltage within ${supply.min_v}V to ${supply.max_v}V  # datasheet supply range of ${supply.pin}`] : []),
    "",
    "module ESP32_Stub:",
    "    # interface stand-in for an ESP32 module; not a real footprint",
    "    power_rail = new ElectricPower",
    "    i2c = new I2C",
    "",
    "module Example:",
    "    esp32 = new ESP32_Stub",
    `    esp32.power_rail.voltage = ${circuit.mcu.rail.voltage}V +/- 5%`,
    `    dev = new ${part}_Module`,
    "    esp32.power_rail ~ dev.power",
    `    esp32.i2c ~ dev.i2c  # SDA = GPIO${circuit.mcu.sda.gpio}, SCL = GPIO${circuit.mcu.scl.gpio}`,
    "",
  ].join("\n");
}

// ---------- drawing ----------

const esc = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A schematic drawing: ESP32, the rails, SDA/SCL with their pull-ups, decoupling, and the IC with every pin wired to its net. */
export function toSvg(circuit: Circuit, caption = ""): string {
  const pins = circuit.part.pins;
  const pitch = 30;
  const railY = 96;
  const sdaY = 190;
  const sclY = 240;
  const icX = 620;
  const icW = 170;
  const icY = 140;
  const icH = Math.max(pins.length * pitch + 20, 130);
  const gndY = Math.max(icY + icH + 50, 330);
  const W = 1000;
  const shunts = circuit.passives.filter((p) => p.purpose === "shunt");
  const H = gndY + 76 + shunts.length * 38;
  const railNet = circuit.mcu.rail.net;
  const colour = (net: string | null) => (net === null ? "#9aa0a6" : net === railNet ? "#c0392b" : net === circuit.mcu.ground_net ? "#2c3e50" : net === circuit.mcu.sda.net ? "#1f6fb2" : net === circuit.mcu.scl.net ? "#1a8f5a" : "#8e44ad");
  const o: string[] = [];
  const line = (x1: number, y1: number, x2: number, y2: number, stroke: string, width = 2) => o.push(`<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${width}"/>`);
  const text = (x: number, y: number, body: string, attrs = "") => o.push(`<text x="${x}" y="${y}" ${attrs}>${esc(body)}</text>`);
  const dot = (x: number, y: number, fill: string) => o.push(`<circle cx="${x}" cy="${y}" r="3.5" fill="${fill}"/>`);

  o.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="Helvetica,Arial,sans-serif" font-size="12">`);
  o.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);
  text(24, 30, `${circuit.mpn} on ESP32: typical application circuit (draft)`, 'font-size="18" font-weight="bold"');
  const row = selectedRow(circuit);
  text(24, 50, `I2C address as wired: ${row ? hex(row.address) : "none the datasheet lists"} (${describeStraps(circuit)})${caption ? ` · ${caption}` : ""}`, 'fill="#555"');

  // rails
  line(150, railY, 900, railY, colour(railNet), 2.5);
  text(906, railY + 4, `${railNet} ${circuit.mcu.rail.voltage} V`, `fill="${colour(railNet)}" font-weight="bold"`);
  line(150, gndY, 900, gndY, colour(GND), 2.5);
  text(906, gndY + 4, "GND", `fill="${colour(GND)}" font-weight="bold"`);

  // ESP32
  o.push(`<rect x="40" y="${icY}" width="130" height="${sclY - icY + 50}" rx="6" fill="#eaf2f8" stroke="#222" stroke-width="1.5"/>`);
  text(105, icY + 22, "ESP32", 'text-anchor="middle" font-weight="bold" font-size="14"');
  text(162, sdaY + 4, `GPIO${circuit.mcu.sda.gpio} SDA`, 'text-anchor="end"');
  text(162, sclY + 4, `GPIO${circuit.mcu.scl.gpio} SCL`, 'text-anchor="end"');
  text(60, icY - 8, "3V3", `fill="${colour(railNet)}"`);
  line(80, icY, 80, railY, colour(railNet));
  line(80, railY, 150, railY, colour(railNet), 2.5);
  line(80, sclY + 50, 80, gndY, colour(GND));
  line(80, gndY, 150, gndY, colour(GND), 2.5);
  text(88, sclY + 66, "GND", `fill="${colour(GND)}"`);

  // Each main net has a vertical trunk left of the IC; pins on that net are wired to it.
  const trunkX: Record<string, number> = { [circuit.mcu.sda.net]: icX - 150, [circuit.mcu.scl.net]: icX - 125, [circuit.mcu.ground_net]: icX - 100, [railNet]: icX - 75 };
  const homeY: Record<string, number> = { [circuit.mcu.sda.net]: sdaY, [circuit.mcu.scl.net]: sclY, [circuit.mcu.ground_net]: gndY, [railNet]: railY };
  const pinY = (index: number) => icY + 24 + index * pitch;
  line(170, sdaY, trunkX[circuit.mcu.sda.net], sdaY, colour(circuit.mcu.sda.net), 2);
  line(170, sclY, trunkX[circuit.mcu.scl.net], sclY, colour(circuit.mcu.scl.net), 2);
  text(178, sdaY - 6, circuit.mcu.sda.net, `fill="${colour(circuit.mcu.sda.net)}" font-weight="bold" font-size="11"`);
  text(178, sclY - 6, circuit.mcu.scl.net, `fill="${colour(circuit.mcu.scl.net)}" font-weight="bold" font-size="11"`);
  for (const [net, x] of Object.entries(trunkX)) {
    const ys = pins.map((pin, index) => (pin.net === net ? pinY(index) : null)).filter((y): y is number => y !== null);
    if (!ys.length) continue;
    line(x, Math.min(homeY[net], ...ys), x, Math.max(homeY[net], ...ys), colour(net), 2);
    if (net === railNet || net === circuit.mcu.ground_net) dot(x, homeY[net], colour(net));
  }

  // pull-ups, drawn from the rail down to their line
  const pullups = circuit.passives.filter((p) => p.purpose === "pullup");
  pullups.forEach((r, index) => {
    const x = 250 + index * 80;
    const other = r.a === railNet ? r.b : r.a;
    const y = other === circuit.mcu.sda.net ? sdaY : other === circuit.mcu.scl.net ? sclY : sclY + 40;
    line(x, railY, x, railY + 30, "#222", 1.5);
    o.push(`<rect x="${x - 7}" y="${railY + 30}" width="14" height="34" fill="#fff" stroke="#222" stroke-width="1.5"/>`);
    line(x, railY + 64, x, y, "#222", 1.5);
    dot(x, railY, colour(railNet));
    dot(x, y, colour(other));
    text(x + 12, railY + 44, r.ref, 'font-weight="bold"');
    text(x + 12, railY + 58, fmtValue(r.value, "Ω"), 'fill="#555" font-size="11"');
  });
  if (!pullups.length) text(250, railY + 50, "(no pull-up resistors)", 'fill="#999" font-style="italic"');

  // decoupling capacitors between a rail-side net and ground, right of the IC
  circuit.passives.filter((p) => p.purpose === "decoupling").forEach((c, index) => {
    const x = 850 - index * 46;
    const mid = (railY + gndY) / 2;
    line(x, railY, x, mid - 5, "#222", 1.5);
    line(x - 11, mid - 5, x + 11, mid - 5, "#222", 2.5);
    line(x - 11, mid + 5, x + 11, mid + 5, "#222", 2.5);
    line(x, mid + 5, x, gndY, "#222", 1.5);
    dot(x, railY, colour(c.a));
    dot(x, gndY, colour(GND));
    text(x + 15, mid - 2, c.ref, 'font-weight="bold"');
    text(x + 15, mid + 12, fmtValue(c.value, "F"), 'fill="#555" font-size="11"');
    if (c.for_pin) text(x + 15, mid + 25, `at ${c.for_pin}`, 'fill="#888" font-size="10"');
  });

  // the IC: every pin with its number, name and the net it is on
  o.push(`<rect x="${icX}" y="${icY}" width="${icW}" height="${icH}" rx="6" fill="#fdf6e3" stroke="#222" stroke-width="1.5"/>`);
  text(icX + icW - 10, icY + icH - 10, circuit.mpn, 'text-anchor="end" font-weight="bold" font-size="14"');
  pins.forEach((pin, index) => {
    const y = pinY(index);
    const c = colour(pin.net);
    const trunk = pin.net !== null ? trunkX[pin.net] : undefined;
    text(icX - 6, y - 5, pin.number, 'text-anchor="end" font-size="9" fill="#888"');
    text(icX + 8, y + 4, pin.name.slice(0, 18));
    if (trunk !== undefined) {
      line(trunk, y, icX, y, c, 2);
      if (y !== homeY[pin.net!]) dot(trunk, y, c);
    } else {
      line(icX - 40, y, icX, y, c, 2);
      const label = pin.net === null ? (pin.no_connect ? "NC ✕" : "OPEN ?") : pin.net;
      o.push(`<rect x="${icX - 46 - label.length * 7.2}" y="${y - 9}" width="${label.length * 7.2 + 4}" height="18" fill="#ffffff"/>`);
      text(icX - 44, y + 4, label, `text-anchor="end" fill="${c}" font-weight="bold"`);
    }
  });
  // Draw the shunt between labeled external nets, not on the ESP32 supply. The matching pin
  // labels above show the connections, including any separate bus-voltage sense input.
  shunts.forEach((r, index) => {
    const y = gndY + 28 + index * 38;
    text(24, y + 4, r.a, `fill="${colour(r.a)}"`);
    line(112, y, 150, y, "#222", 1.5);
    o.push(`<rect x="150" y="${y - 7}" width="46" height="14" fill="#fff" stroke="#222" stroke-width="1.5"/>`);
    text(148, y + 23, `${r.ref} ${fmtValue(r.value, "Ω")}`);
    line(196, y, 234, y, "#222", 1.5);
    text(244, y + 4, r.b, `fill="${colour(r.b)}"`);
    text(360, y + 4, "Reference shunt; external source and load not shown.", 'fill="#555"');
  });
  text(24, H - 34, "Draft application circuit; not a reviewed design.", 'font-size="10" fill="#777"');
  text(24, H - 18, `Source: ${circuit.source_url}`, 'font-size="10" fill="#777"');
  o.push("</svg>");
  return o.join("\n");
}
