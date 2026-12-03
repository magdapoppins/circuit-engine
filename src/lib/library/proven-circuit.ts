import { readFileSync } from "node:fs";
import { join } from "node:path";
import { safeName } from "../driver/run";
import { selectedRow, type Circuit } from "../kit/circuit";
import { kitRoot, type Loaded } from "./read";

/** A repo fixture, driver-only gate or fleet verdict is not a distributable proven kit. */
export function provenCircuit(part: Loaded): Circuit | null {
  const { run, spec, circuit_facts: facts } = part;
  if (!part.live || !spec || !facts || !part.files.length || !run || run.partial || run.mutate !== null ||
    run.proven !== true || run.mpn !== part.mpn || run.datasheet_url !== spec.datasheet_url) return null;

  try {
    const circuit = JSON.parse(readFileSync(join(kitRoot(), safeName(part.mpn), "run", "circuit.json"), "utf8")) as Circuit;
    if (circuit.mpn !== part.mpn || circuit.source_url !== facts.source_url || circuit.fetched_at !== facts.fetched_at) return null;
    const selected = selectedRow(circuit);
    if (!selected || !run.address || Number(run.address) !== selected.address) return null;
    return circuit;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
