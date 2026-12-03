// KiCad schematic import: a .kicad_sch becomes the netlist the check reads. The fixture is hand-written (no kicad-cli here):
// geometry is checked against the numbers in the fixture, not against KiCad's own export.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importSchematic, pinPoint } from "@/lib/check/schematic";
import { netOf, parseNetlist } from "@/lib/check/netlist";

const FIX = join(__dirname, "fixtures", "check", "schematic");
const divider = () => readFileSync(join(FIX, "divider.kicad_sch"), "utf8");

describe("schematic import", () => {
  it("turns a single-sheet schematic into a netlist the check reads", () => {
    const result = importSchematic(divider(), "divider.kicad_sch");
    const n = parseNetlist(result.netlist);
    expect([...n.components.keys()].sort()).toEqual(["C1", "R1", "R2", "R3"]);
    expect(n.components.get("R1")).toMatchObject({ value: "10k", part: "R", lib: "Device", fields: { MPN: "RC0603FR-0710KL" } });
    expect(n.components.get("C1")?.description).toBe("Unpolarized capacitor");
    expect(result.components).toBe(4);
    expect(result.nets).toBe(6);
  });

  it("names nets from power symbols and labels, and joins pins through wires", () => {
    const n = parseNetlist(importSchematic(divider()).netlist);
    expect(netOf(n, "R1", "1")?.name).toBe("+3V3");
    expect(netOf(n, "R1", "2")?.name).toBe("ADC");
    expect(netOf(n, "C1", "1")?.name).toBe("ADC");
    expect(netOf(n, "C1", "2")?.name).toBe("GND");
    expect(netOf(n, "C1", "2")?.nodes.map((node) => node.ref)).toEqual(["C1"]);
  });

  it("follows a rotated symbol: R3 is turned 90 degrees and its pin 1 still lands on ADC", () => {
    const n = parseNetlist(importSchematic(divider()).netlist);
    expect(netOf(n, "R3", "1")?.name).toBe("ADC");
    expect(netOf(n, "R3", "2")?.name).toBe("unconnected-(R3-Pad2)");
  });

  it("gives every unconnected pin its own KiCad-style net, as a netlist export does", () => {
    const n = parseNetlist(importSchematic(divider()).netlist);
    expect(netOf(n, "R2", "1")?.name).toBe("unconnected-(R2-Pad1)");
    expect(netOf(n, "R2", "2")?.name).toBe("unconnected-(R2-Pad2)");
  });

  it("maps lib pin positions with rotation and mirror", () => {
    const at = { x: 100, y: 50, rot: 0 };
    expect(pinPoint({ x: 0, y: 3.81 }, at, "")).toEqual({ x: 100, y: 46.19 });
    const turned = pinPoint({ x: 0, y: 3.81 }, { x: 180, y: 50, rot: 90 }, "");
    expect(turned.x).toBeCloseTo(176.19, 6);
    expect(turned.y).toBeCloseTo(50, 6);
    expect(pinPoint({ x: 1, y: 0 }, { x: 0, y: 0, rot: 0 }, "y")).toEqual({ x: -1, y: 0 });
  });

  it("refuses hierarchical sheets and files that are not schematics", () => {
    const withSheet = divider().replace("(sheet_instances", '(sheet (at 0 0) (size 10 10) (property "Sheetname" "sub") (pin "x" input (at 0 0 0)))\n\t(sheet_instances');
    expect(() => importSchematic(withSheet)).toThrow(/hierarchical sheets are not supported/);
    expect(() => importSchematic("(export (version \"E\"))")).toThrow(/not a KiCad schematic/);
  });
});
