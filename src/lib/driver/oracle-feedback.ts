import { unitScale, type Spec } from "./spec";

/** Annotate the native oracle's first failure. Never change its inputs, tolerance or verdict. */
export function oracleFailureDetail(name: string, detail: string, spec?: Spec): string {
  const oracle = /^oracle_(\d+)$/.exec(name);
  const measurement = oracle && spec?.measurements[Number(oracle[1])];
  if (!measurement) return detail;
  const vector = /^(\S+) raw (0x[0-9a-f]+): wanted (\S+) ± (\S+), got ([^\s;]+)(.*)$/i.exec(detail);
  if (!vector || vector[1] !== measurement.id) return detail;
  const [, id, raw, expected, tolerance, got, notes] = vector;
  const { unit, quantity } = measurement;
  const label = id === quantity ? id : `${quantity} (read_${id})`;
  const context = `${label} raw ${raw}: wanted ${expected}${unit ? ` ${unit}` : ""} ± ${tolerance}, got ${got}${notes}`;
  const ratio = Number(got) / Number(expected);
  if (!unit || notes.startsWith(" (read failed)") || !Number.isFinite(ratio) || ratio <= 0) return context;

  const [scale, base] = unitScale(unit);
  // Diagnose only recognized prefixes of this base unit. Allow for float rounding.
  const symbol = unit.slice(-base.length);
  for (const prefix of ["n", "µ", "m", "", "k"]) {
    const otherUnit = prefix + symbol;
    const [otherScale, otherBase] = unitScale(otherUnit);
    if (otherBase !== base || otherScale === scale) continue;
    const factor = scale / otherScale;
    if (Math.abs(ratio / factor - 1) > 0.01) continue;
    const multiple = Number((factor > 1 ? factor : 1 / factor).toPrecision(4));
    return `${context}; ${multiple}x ${factor > 1 ? "high" : "low"}: appears to return ${otherUnit}, but the datasheet value is in ${unit}`;
  }
  return context;
}
