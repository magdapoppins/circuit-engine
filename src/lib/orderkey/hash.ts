// The design an order key is bound to: sha256 over the normalised netlist, the firmware files and the part mapping.
// Reordering components, nets or nodes in the netlist, or the files in the upload, does not change the hash;
// changing a connection, a value, a firmware byte or which reference is which part does.
import type { Mapping } from "../check/board";
import type { FwFile } from "../check/scan";

export { designHashFromComponents, fingerprint, firmwareHash, mappingHash, normaliseNetlist, sha256 } from "./hash-core.mjs";

export interface Fingerprint {
  /** sha256 of the normalised netlist. */
  netlist: string;
  /** Per firmware file, by path; null when only the combined firmware hash was given. */
  files: Record<string, string> | null;
  /** sha256 over the sorted "path sha" lines. */
  firmware: string;
  /** sha256 of the sorted REF=MPN lines and the MCU reference. */
  mapping: string;
  design_hash: string;
}

export interface DesignInput {
  netlist: string;
  /** The firmware files, or ... */
  firmware?: FwFile[];
  /** ... the combined firmware hash of an earlier fingerprint. */
  firmware_hash?: string;
  parts: Mapping[];
  mcu?: string;
}

/** What differs between the design that passed and the one presented now, in words an agent can act on. */
export function changedSince(passed: Fingerprint, now: Fingerprint): string[] {
  const changed: string[] = [];
  if (passed.netlist !== now.netlist) changed.push("netlist");
  if (passed.firmware !== now.firmware) {
    if (passed.files && now.files) {
      const before = passed.files;
      const after = now.files;
      for (const path of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
        if (!(path in after)) changed.push(`firmware file ${path} (removed)`);
        else if (!(path in before)) changed.push(`firmware file ${path} (added)`);
        else if (before[path] !== after[path]) changed.push(`firmware file ${path}`);
      }
    } else changed.push("firmware (only its hash was given, so not which file)");
  }
  if (passed.mapping !== now.mapping) changed.push("part mapping");
  return changed;
}
