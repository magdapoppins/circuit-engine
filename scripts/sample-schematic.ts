// Turns a KiCad netlist into a single-sheet .kicad_sch with the same parts, pins and net names, for testing the
// schematic import end to end. Each part gets a plain box symbol with its netlist pins on the left; every connected
// pin gets a short wire and a label named after its net. Unconnected pins get nothing (the importer names them
// unconnected-(REF-PadN), as KiCad does).
//
//   pnpm exec tsx scripts/sample-schematic.ts <in.net> <out.kicad_sch>
//
// Used for public/workstation/samples/ (the Workstation's "sample board" buttons) and test/schematic-roundtrip.test.ts.
import { readFileSync, writeFileSync } from "node:fs";
import { parseNetlist, shortNet, type Netlist } from "../src/lib/check/netlist";

const PITCH = 2.54, PIN_LEN = 2.54, STUB = 5.08;
const q = (s: string) => JSON.stringify(s);
let seq = 0;
const uuid = () => `00000000-0000-4000-8000-${(++seq).toString(16).padStart(12, "0")}`;
const r2 = (n: number) => Math.round(n * 100) / 100;

export function netlistToSchematic(netlist: Netlist, title = "sample"): string {
  seq = 0;
  // pins per library symbol: the union over every placed part of that symbol, in pin-number order
  const pinsByPart = new Map<string, Map<string, string>>();
  const libId = (c: { lib: string; part: string }) => `${c.lib || "Sample"}:${c.part || "PART"}`;
  for (const net of netlist.nets) for (const node of net.nodes) {
    const comp = netlist.components.get(node.ref); if (!comp) continue;
    const pins = pinsByPart.get(libId(comp)) ?? new Map<string, string>();
    pins.set(node.pin, node.name || pins.get(node.pin) || "~");
    pinsByPart.set(libId(comp), pins);
  }
  const order = (pins: Map<string, string>) => [...pins.keys()].sort((a, b) => (Number(a) || 0) - (Number(b) || 0) || a.localeCompare(b));
  const prop = (name: string, value: string, x: number, y: number, hide = false) =>
    `(property ${q(name)} ${q(value)} (at ${r2(x)} ${r2(y)} 0) (effects (font (size 1.27 1.27))${hide ? " (hide yes)" : ""}))`;

  const lib: string[] = [];
  for (const [id, pins] of pinsByPart) {
    const name = id.split(":")[1], list = order(pins), h = Math.max(1, list.length) * PITCH;
    lib.push(`(symbol ${q(id)}
      (pin_names (offset 1.016)) (in_bom yes) (on_board yes)
      ${prop("Reference", "U", 0, h / 2 + 2.54)} ${prop("Value", name, 0, -h / 2 - 2.54)}
      (symbol ${q(`${name}_0_1`)} (rectangle (start -5.08 ${r2(h / 2 + 1.27)}) (end 5.08 ${r2(-h / 2 - 1.27)}) (stroke (width 0.254) (type default)) (fill (type background))))
      (symbol ${q(`${name}_1_1`)}
        ${list.map((pin, i) => `(pin passive line (at -7.62 ${r2(h / 2 - i * PITCH - PITCH / 2)} 0) (length ${PIN_LEN}) (name ${q(pins.get(pin) || "~")} (effects (font (size 1.27 1.27)))) (number ${q(pin)} (effects (font (size 1.27 1.27)))))`).join("\n        ")}
      ))`);
  }

  // place parts on a grid; lib y is up, sheet y is down: a pin at lib (px, py) sits at sheet (X + px, Y - py)
  const body: string[] = [];
  const comps = [...netlist.components.values()];
  const netAt = new Map<string, string>();
  for (const net of netlist.nets) for (const node of net.nodes) netAt.set(`${node.ref}/${node.pin}`, shortNet(net.name));
  comps.forEach((c, i) => {
    const pins = order(pinsByPart.get(libId(c)) ?? new Map()), h = Math.max(1, pins.length) * PITCH;
    const X = 40 + (i % 4) * 60, Y = 40 + Math.floor(i / 4) * 70;
    const fields = Object.entries(c.fields || {}).filter(([k]) => !/^(Reference|Value|Footprint|Datasheet)$/i.test(k));
    body.push(`(symbol (lib_id ${q(libId(c))}) (at ${X} ${Y} 0) (unit 1) (exclude_from_sim no) (in_bom yes) (on_board yes) (dnp no) (uuid ${q(uuid())})
      ${prop("Reference", c.ref, X, Y - h / 2 - 3)} ${prop("Value", c.value || c.part, X, Y + h / 2 + 3)}
      ${prop("Footprint", c.footprint || "", X, Y, true)} ${prop("Datasheet", c.fields?.Datasheet || "~", X, Y, true)}
      ${fields.map(([k, v]) => prop(k, v, X, Y, true)).join(" ")}
      ${pins.map(pin => `(pin ${q(pin)} (uuid ${q(uuid())}))`).join(" ")})`);
    pins.forEach((pin, k) => {
      const net = netAt.get(`${c.ref}/${pin}`);
      if (!net || /^unconnected-/i.test(net)) return;
      const px = r2(X - 7.62), py = r2(Y - (h / 2 - k * PITCH - PITCH / 2)), lx = r2(px - STUB);
      body.push(`(wire (pts (xy ${px} ${py}) (xy ${lx} ${py})) (stroke (width 0) (type default)) (uuid ${q(uuid())}))`);
      body.push(`(label ${q(net)} (at ${lx} ${py} 0) (fields_autoplaced yes) (effects (font (size 1.27 1.27)) (justify right bottom)) (uuid ${q(uuid())}))`);
    });
  });

  return `(kicad_sch
  (version 20231120)
  (generator "circuit-engine-sample")
  (generator_version "1")
  (uuid ${q(uuid())})
  (paper "A3")
  (title_block (title ${q(title)}) (comment 1 "Generated from a netlist for testing the schematic import; boxes, not real symbols."))
  (lib_symbols
    ${lib.join("\n    ")}
  )
  ${body.join("\n  ")}
  (sheet_instances (path "/" (page "1")))
)
`;
}

if (process.argv[1] && /sample-schematic\.ts$/.test(process.argv[1])) {
  const [input, output] = process.argv.slice(2);
  if (!input || !output) { console.error("usage: tsx scripts/sample-schematic.ts <in.net> <out.kicad_sch>"); process.exit(2); }
  const netlist = parseNetlist(readFileSync(input, "utf8")) as Netlist;
  writeFileSync(output, netlistToSchematic(netlist, output.replace(/^.*[\\/]/, "").replace(/\.kicad_sch$/, "")));
  console.log(`${output}: ${netlist.components.size} parts, ${netlist.nets.length} nets`);
}
