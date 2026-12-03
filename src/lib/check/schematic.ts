// KiCad schematic import: a single-sheet .kicad_sch (KiCad 6 and later) becomes the same kicadsexpr netlist text that
// `kicad-cli sch export netlist` writes, so the check reads it unchanged. No kicad-cli is needed on the server.
//
// What it follows: placed symbols and their pins (lib_symbols geometry, mirror, rotation, unit), wires, junctions,
// no-connect markers, local / global / hierarchical labels and power symbols (their value names the net).
// What it refuses: hierarchical sheets (a `(sheet ...)` block). Geometry is checked only against fixtures written
// by hand; verify against a real export before trusting a board (see docs/notes/schematic-import.md).
import { parseNetlist, parseSexpr, type Sx } from "./netlist";

export const SCHEMATIC_LIMIT_BYTES = 2_000_000;

type List = Sx[];
interface Pt { x: number; y: number }
interface LibPin extends Pt { number: string; name: string; type: string; unit: number }
interface LibSymbol { pins: LibPin[]; description: string }
interface Placed { ref: string; value: string; footprint: string; lib: string; part: string; fields: Record<string, string>; description: string; at: Pt & { rot: number }; mirror: string; unit: number; power: boolean; flag: boolean; pins: { number: string; name: string; type: string; at: Pt }[] }

const isList = (value: Sx | undefined): value is List => Array.isArray(value);
const kids = (list: List, name: string): List[] => list.filter((item): item is List => isList(item) && item[0] === name);
const kid = (list: List | undefined, name: string): List | undefined => (list ? kids(list, name)[0] : undefined);
const text = (list: List | undefined, index = 1): string => {
  const value = list?.[index];
  return typeof value === "string" ? value : "";
};
const numberAt = (list: List | undefined, index: number): number => {
  const value = Number(list?.[index]);
  return Number.isFinite(value) ? value : 0;
};
const placeAt = (list: List | undefined): Pt & { rot: number } => {
  const at = kid(list, "at");
  return { x: numberAt(at, 1), y: numberAt(at, 2), rot: numberAt(at, 3) };
};
const quote = (value: string) => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
const STANDARD_PROPERTIES = new Set(["Reference", "Value", "Footprint", "Datasheet", "Description"]);

/** Symbols in lib_symbols are named "Lib:Part"; sub-symbols "Part_<unit>_<style>" hold the pins. Unit 0 is shared. */
function readLibrary(top: List): Map<string, LibSymbol> {
  const library = new Map<string, LibSymbol>();
  for (const symbol of kids(kid(top, "lib_symbols") ?? [], "symbol")) {
    const name = text(symbol);
    const pins: LibPin[] = [];
    for (const sub of kids(symbol, "symbol")) {
      const match = /_(\d+)_\d+$/.exec(text(sub));
      const unit = match ? Number(match[1]) : 0;
      for (const pin of kids(sub, "pin")) {
        const at = placeAt(pin);
        pins.push({ x: at.x, y: at.y, number: text(kid(pin, "number")), name: text(kid(pin, "name")), type: text(pin, 1), unit });
      }
    }
    const description = kids(symbol, "property").find((p) => text(p) === "ki_description");
    library.set(name, { pins, description: description ? text(description, 2) : "" });
  }
  return library;
}

/** Pin position on the sheet: lib y points up, the sheet y points down; then mirror, then rotation (counter-clockwise on screen). */
export function pinPoint(pin: Pt, at: Pt & { rot: number }, mirror: string): Pt {
  let x = pin.x;
  let y = -pin.y;
  if (mirror === "x") y = -y;
  if (mirror === "y") x = -x;
  const angle = (at.rot * Math.PI) / 180;
  const rx = x * Math.cos(angle) + y * Math.sin(angle);
  const ry = -x * Math.sin(angle) + y * Math.cos(angle);
  return { x: at.x + rx, y: at.y + ry };
}

const keyOf = (p: Pt) => `${Math.round(p.x * 1000)},${Math.round(p.y * 1000)}`;

function onSegment(p: Pt, a: Pt, b: Pt): boolean {
  const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  if (Math.abs(cross) > 1e-3) return false;
  const within = (v: number, lo: number, hi: number) => v >= Math.min(lo, hi) - 1e-3 && v <= Math.max(lo, hi) + 1e-3;
  return within(p.x, a.x, b.x) && within(p.y, a.y, b.y);
}

class Groups {
  private parent = new Map<string, string>();
  find(key: string): string {
    if (!this.parent.has(key)) this.parent.set(key, key);
    let root = key;
    while (this.parent.get(root) !== root) root = this.parent.get(root) as string;
    this.parent.set(key, root);
    return root;
  }
  union(a: string, b: string) {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent.set(ra, rb);
  }
}

export interface SchematicImport {
  netlist: string;
  components: number;
  nets: number;
  warnings: string[];
}

/** Convert a KiCad schematic to a KiCad netlist. Throws with a readable message when it cannot. */
export function importSchematic(source: string, fileName = "schematic.kicad_sch"): SchematicImport {
  if (source.length > SCHEMATIC_LIMIT_BYTES) throw new Error(`the schematic is larger than ${SCHEMATIC_LIMIT_BYTES / 1e6} MB`);
  const top = parseSexpr(source).find((item): item is List => isList(item) && item[0] === "kicad_sch");
  if (!top) throw new Error('not a KiCad schematic: no (kicad_sch ...) list. Export the file from KiCad 6 or later (.kicad_sch).');
  if (kids(top, "sheet").length) throw new Error("hierarchical sheets are not supported: flatten the design to one sheet, or export the netlist with kicad-cli");

  const warnings: string[] = [];
  const library = readLibrary(top);
  const groups = new Groups();

  // Placed symbols.
  const placed: Placed[] = [];
  for (const symbol of kids(top, "symbol")) {
    const libId = text(kid(symbol, "lib_id"));
    const lib = library.get(libId);
    if (!lib) throw new Error(`symbol ${libId || "(unnamed)"} has no library definition in the schematic`);
    const props = new Map<string, string>();
    for (const p of kids(symbol, "property")) props.set(text(p), text(p, 2));
    const ref = props.get("Reference") ?? "";
    const [libName = "", partName = libId] = libId.includes(":") ? [libId.slice(0, libId.indexOf(":")), libId.slice(libId.indexOf(":") + 1)] : ["", libId];
    const at = placeAt(symbol);
    const mirror = text(kid(symbol, "mirror"));
    const unit = numberAt(kid(symbol, "unit"), 1) || 1;
    const fields: Record<string, string> = {};
    for (const [name, value] of props) if (!STANDARD_PROPERTIES.has(name) && !name.startsWith("ki_")) fields[name] = value;
    const power = libName === "power" || libId.startsWith("power:");
    const flag = ref.startsWith("#FLG") || partName === "PWR_FLAG";
    const pins = lib.pins
      .filter((pin) => pin.unit === 0 || pin.unit === unit)
      .map((pin) => ({ number: pin.number, name: pin.name, type: pin.type, at: pinPoint(pin, at, mirror) }));
    placed.push({ ref, value: props.get("Value") ?? "", footprint: props.get("Footprint") ?? "", lib: libName, part: partName, fields, description: lib.description, at, mirror, unit, power, flag, pins });
  }

  // Wires, junctions and labels.
  const wires: { a: Pt; b: Pt }[] = [];
  for (const wire of kids(top, "wire")) {
    const points = kids(kid(wire, "pts") ?? [], "xy").map((xy) => ({ x: numberAt(xy, 1), y: numberAt(xy, 2) }));
    for (let i = 0; i + 1 < points.length; i++) wires.push({ a: points[i], b: points[i + 1] });
  }
  for (const wire of wires) groups.union(keyOf(wire.a), keyOf(wire.b));
  const junctions = kids(top, "junction").map(placeAt);
  const labels: { name: string; p: Pt; kind: "local" | "global" }[] = [];
  for (const label of [...kids(top, "label"), ...kids(top, "hierarchical_label")]) labels.push({ name: text(label), p: placeAt(label), kind: "local" });
  for (const label of kids(top, "global_label")) labels.push({ name: text(label), p: placeAt(label), kind: "global" });

  // A point that sits on a wire is joined to it when it is a pin, a label or a junction (KiCad's rule for wire ends).
  const joinToWires = (p: Pt) => {
    const key = keyOf(p);
    groups.find(key);
    for (const wire of wires) if (onSegment(p, wire.a, wire.b)) groups.union(key, keyOf(wire.a));
  };
  for (const junction of junctions) joinToWires(junction);
  for (const label of labels) joinToWires(label.p);
  for (const symbol of placed) for (const pin of symbol.pins) joinToWires(pin.at);
  // Pins that touch at the same point are one net (power symbols on component pins, pins on one node).
  for (const symbol of placed) for (const pin of symbol.pins) groups.find(keyOf(pin.at));
  // Same name, same net: labels with one name are connected on the sheet (local) or everywhere (global), and power
  // symbols with one value are one net, also with a label of that name. This importer reads a single sheet, so all
  // of them join by name.
  const firstWithName = new Map<string, string>();
  const joinByName = (name: string, key: string) => {
    if (!name) return;
    const earlier = firstWithName.get(name);
    if (earlier) groups.union(earlier, key);
    else firstWithName.set(name, key);
  };
  for (const symbol of placed) if (symbol.power) for (const pin of symbol.pins) joinByName(symbol.value, keyOf(pin.at));
  for (const label of labels) joinByName(label.name, keyOf(label.p));

  // Net names: power symbol values, then global labels, then local labels (KiCad's order of precedence, simplified).
  const names = new Map<string, string[]>();
  const addName = (root: string, name: string) => {
    if (!name) return;
    names.set(root, [...(names.get(root) ?? []), name]);
  };
  for (const symbol of placed) if (symbol.power) for (const pin of symbol.pins) addName(groups.find(keyOf(pin.at)), symbol.value);
  for (const label of labels.filter((l) => l.kind === "global")) addName(groups.find(keyOf(label.p)), label.name);
  for (const label of labels.filter((l) => l.kind === "local")) addName(groups.find(keyOf(label.p)), label.name);

  // Component pins become nodes; power symbols and flags only name nets.
  const nodes = new Map<string, { ref: string; pin: string; name: string; type: string; key: string }[]>();
  for (const symbol of placed) {
    if (symbol.power || symbol.flag) continue;
    if (!symbol.ref) warnings.push(`a ${symbol.part} symbol has no reference and was skipped`);
    for (const pin of symbol.pins) {
      const root = groups.find(keyOf(pin.at));
      nodes.set(root, [...(nodes.get(root) ?? []), { ref: symbol.ref, pin: pin.number, name: pin.name, type: pin.type, key: root }]);
    }
  }
  const components = placed.filter((s) => !s.power && !s.flag && s.ref);

  const netLines: string[] = [];
  let code = 1;
  const usedNames = new Set<string>();
  for (const [root, pins] of nodes) {
    const named = [...new Set(names.get(root) ?? [])];
    if (named.length > 1) warnings.push(`net ${named.join(" / ")} is joined by wires: the names are one net`);
    let name = named[0];
    if (!name) {
      const first = [...pins].sort((a, b) => (a.ref + a.pin).localeCompare(b.ref + b.pin, undefined, { numeric: true }))[0];
      name = pins.length === 1 ? `unconnected-(${first.ref}-Pad${first.pin})` : `Net-(${first.ref}-Pad${first.pin})`;
    }
    if (usedNames.has(name)) name = `${name}-${code}`;
    usedNames.add(name);
    const nodeLines = pins.map((pin) => `      (node (ref ${quote(pin.ref)}) (pin ${quote(pin.pin)}) (pinfunction ${quote(pin.name || "~")}) (pintype ${quote(pin.type || "passive")}))`);
    netLines.push(`    (net (code ${quote(String(code++))}) (name ${quote(name)})\n${nodeLines.join("\n")}\n    )`);
  }
  // Nets with only power names and no component pins are not part of the netlist (KiCad omits them too).

  const compLines = components.map((c) => {
    const fieldLines = [
      `        (field (name "Footprint") ${quote(c.footprint)})`,
      `        (field (name "Datasheet") ${quote("")})`,
      `        (field (name "Description") ${quote(c.description)})`,
      ...Object.entries(c.fields).map(([name, value]) => `        (field (name ${quote(name)}) ${quote(value)})`),
    ];
    return [
      "    (comp",
      `      (ref ${quote(c.ref)})`,
      `      (value ${quote(c.value)})`,
      `      (footprint ${quote(c.footprint)})`,
      "      (fields",
      ...fieldLines,
      "      )",
      "      (libsource",
      `        (lib ${quote(c.lib)})`,
      `        (part ${quote(c.part)})`,
      `        (description ${quote(c.description)})`,
      "      )",
      "    )",
    ].join("\n");
  });

  const netlist = [
    "(export",
    '  (version "E")',
    "  (design",
    `    (source ${quote(fileName)})`,
    '    (tool "arctic schematic import")',
    "  )",
    "  (components",
    ...compLines,
    "  )",
    "  (nets",
    ...netLines,
    "  )",
    ")",
    "",
  ].join("\n");

  // The check reads this file with the same reader as a KiCad export: check that it parses and has content.
  const parsed = parseNetlist(netlist);
  if (!parsed.components.size) throw new Error("the schematic has no components");
  return { netlist, components: parsed.components.size, nets: parsed.nets.length, warnings };
}
