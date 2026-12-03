// The sample schematics in public/workstation/samples/ (made by scripts/sample-schematic.ts from the check fixtures)
// must import back to the same board: same parts, every connected pin on a net of the same name, and the check reads
// the same board findings as from the reference netlist.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCheck } from "@/lib/check/check";
import { parseNetlist, shortNet, type Netlist } from "@/lib/check/netlist";
import { importSchematic } from "@/lib/check/schematic";
import { netlistToSchematic } from "../scripts/sample-schematic";

const FIX = join(__dirname, "fixtures", "check");
const SAMPLES = join(__dirname, "..", "public", "workstation", "samples");
const read = (path: string) => readFileSync(path, "utf8");

// net name -> sorted "REF/pin" list, connected nets only (unconnected-* names differ by tool and carry one pin)
function shape(netlist: Netlist): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const net of netlist.nets) {
    const name = shortNet(net.name);
    if (/^unconnected-/i.test(name) || net.nodes.length < 2) continue;
    out[name] = net.nodes.map((n) => `${n.ref}/${n.pin}`).sort();
  }
  return out;
}
const boardFindings = async (netlist: string) =>
  (await runCheck({ netlist, firmware: [], parts: [{ ref: "U3", mpn: "TMP117" }], kitRoot: join(FIX, "kit"), workDir: "", pio: false }))
    .findings.filter((f) => f.id !== "firmware_missing").map((f) => `${f.severity}:${f.id}`).sort();

describe.each([
  ["clean board", "board/tmpnode.net", "tmpnode.kicad_sch"],
  ["ADD0 strapped to 3V3", "faults/strap_vcc.net", "tmpnode-strap-vcc.kicad_sch"],
])("sample schematic: %s", (_label, reference, sample) => {
  const ref = parseNetlist(read(join(FIX, reference))) as Netlist;

  it("is what the generator makes from the reference netlist (regenerate after changing either)", () => {
    expect(read(join(SAMPLES, sample)).replace(/\r\n/g, "\n")).toBe(netlistToSchematic(ref, sample.replace(/\.kicad_sch$/, "")));
  });

  it("imports to the same parts and the same connected nets", () => {
    const imported = importSchematic(read(join(SAMPLES, sample)), sample);
    const got = parseNetlist(imported.netlist) as Netlist;
    expect([...got.components.keys()].sort()).toEqual([...ref.components.keys()].sort());
    for (const [key, comp] of ref.components) expect(got.components.get(key)).toMatchObject({ value: comp.value, part: comp.part });
    expect(shape(got)).toEqual(shape(ref));
    expect(imported.warnings).toEqual([]);
  });

  it("gives the check the same board findings as the reference netlist", async () => {
    const imported = importSchematic(read(join(SAMPLES, sample)), sample).netlist;
    expect(await boardFindings(imported)).toEqual(await boardFindings(read(join(FIX, reference))));
  });
});
