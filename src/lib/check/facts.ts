// The facts we hold about a part: the stored kit (out/kit/<MPN>/base.json), read without running anything.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Spec } from "../driver/spec";
import type { CircuitFacts } from "../kit/facts";

export interface PartFacts {
  /** The stored kit's part number (the customer may have given a longer ordering code). */
  mpn: string;
  spec: Spec;
  circuit: CircuitFacts;
}

export type FactsLookup = { ok: true; facts: PartFacts } | { ok: false; missing: string };

export const kitRoot = (root?: string) => resolve(root ?? (process.env.KIT_OUT_ROOT ? join(process.env.KIT_OUT_ROOT, "kit") : join(process.cwd(), "out", "kit")));

const norm = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Part numbers with a stored kit that can be checked (I2C, with pin and address facts). */
export function storedParts(root?: string): string[] {
  const dir = kitRoot(root);
  if (!existsSync(dir)) return [];
  const seen = new Map<string, string>();
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith("_") || !existsSync(join(dir, name, "base.json"))) continue;
    const found = loadFacts(name, root, true);
    if (found.ok && !seen.has(norm(found.facts.mpn))) seen.set(norm(found.facts.mpn), found.facts.mpn);
  }
  return [...seen.values()];
}

/**
 * Facts for a part number. "TMP117AIDRVR" finds the kit stored as "TMP117": the longest stored name the given
 * number starts with. Nothing is fetched or generated here.
 */
export function loadFacts(mpn: string, root?: string, exact = false): FactsLookup {
  const dir = kitRoot(root);
  const wanted = norm(mpn);
  if (!wanted) return { ok: false, missing: "no part number given" };
  const names = existsSync(dir) ? readdirSync(dir).filter((name) => !name.startsWith("_") && existsSync(join(dir, name, "base.json"))) : [];
  const candidates = names
    .filter((name) => (exact ? norm(name) === wanted : norm(name).length >= 4 && wanted.startsWith(norm(name))))
    .sort((a, b) => norm(b).length - norm(a).length || a.localeCompare(b));
  if (!candidates.length) return { ok: false, missing: `no stored facts for ${mpn}: run a kit for it first (POST /api/v1/kit), then check again` };
  let why = "";
  for (const name of candidates) {
    let base: { mpn?: string; spec?: Spec | null; circuit_facts?: CircuitFacts | null };
    try {
      base = JSON.parse(readFileSync(join(dir, name, "base.json"), "utf8")) as typeof base;
    } catch {
      why ||= `the stored facts for ${name} cannot be read`;
      continue;
    }
    const spec = base.spec;
    const circuit = base.circuit_facts;
    if (!spec || !circuit) why ||= `the stored kit for ${name} has no ${spec ? "pin and address" : "datasheet"} facts (its datasheet read did not succeed)`;
    else if ((spec.bus ?? "").toUpperCase() !== "I2C") why ||= `${name} is not stored as an I2C part (bus: ${spec.bus ?? "unknown"})`;
    else if (!circuit.pins.some((pin) => pin.role === "i2c_sda") || !circuit.pins.some((pin) => pin.role === "i2c_scl")) why ||= `the stored facts for ${name} do not say which pins are SDA and SCL`;
    else if (!circuit.address_table.length && !spec.i2c_addresses.length) why ||= `the stored facts for ${name} hold no I2C address`;
    else return { ok: true, facts: { mpn: base.mpn ?? name, spec, circuit } };
  }
  return { ok: false, missing: why };
}
