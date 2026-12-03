// The vote: every reading (vision, and the text readings when READER=both) reports facts in the text pipeline's
// comparable form; per fact the readings either agree or leave candidates with their supporters.
import { unitScale, type Fact, type Facts } from "../driver/spec";

export interface Reading {
  /** "text#1", "claude-sonnet-5-5#2" ... */
  id: string;
  source: "text" | "vision";
  /** Pass id -> facts of that pass. A pass the reading did not answer is absent. */
  passes: Map<string, Facts>;
  /** Pass id -> fact key -> page (vision readings only). */
  where?: Map<string, Map<string, { page: number; pointer: string }>>;
}

export interface VoteCandidate {
  cmp: string;
  value: unknown;
  supporters: string[];
}

export interface FactVote {
  pass: string;
  key: string;
  /** Readings that reported this fact at all. */
  reporters: number;
  /** Most supported first. */
  candidates: VoteCandidate[];
  /** The candidate the vote settles on, or null. */
  winner: VoteCandidate | null;
  /** More than one value was reported. */
  contested: boolean;
  page: number | null;
}

const sig = (value: number) => String(Number(value.toPrecision(4)));

/**
 * Comparable form used by the vote. The text pipeline's own `cmp`, except that a linear conversion is compared in
 * the base unit: 0.01 mV per LSB and 0.00001 V per LSB are the same reading, but 0.01 mA per LSB is not.
 */
export function voteCmp(fact: Fact): string {
  if (!fact.key.startsWith("meas:")) return fact.cmp;
  const value = fact.value as { unit?: string; conversion?: { linear: boolean; scale_numerator?: number; scale_denominator?: number; offset?: number } };
  const conversion = value.conversion;
  if (!conversion?.linear || !conversion.scale_denominator) return fact.cmp;
  const [factor, base] = unitScale(value.unit ?? "");
  const head = fact.cmp.split("|").slice(0, 5);
  return [...head, `unit:${base}`, `lin:${sig(((conversion.scale_numerator ?? 0) / conversion.scale_denominator) * factor)}:${sig((conversion.offset ?? 0) * factor)}`].join("|");
}

/**
 * Settled by vote: one value has at least two supporters, more than half of the readings that reported the fact,
 * and no rival value has two supporters of its own (two text readings agreeing against the vision readings is a
 * dispute, not a minority).
 */
export function vote(readings: Reading[], passes: string[]): FactVote[] {
  const out: FactVote[] = [];
  for (const pass of passes) {
    const keys = new Set(readings.flatMap((r) => [...(r.passes.get(pass)?.keys() ?? [])]));
    for (const key of keys) {
      const candidates: VoteCandidate[] = [];
      const pages = new Map<string, number[]>();
      let reporters = 0;
      for (const reading of readings) {
        const fact = reading.passes.get(pass)?.get(key);
        if (!fact) continue;
        reporters++;
        const cmp = voteCmp(fact);
        let candidate = candidates.find((c) => c.cmp === cmp);
        if (!candidate) candidates.push((candidate = { cmp, value: fact.value, supporters: [] }));
        candidate.supporters.push(reading.id);
        const page = reading.where?.get(pass)?.get(key)?.page;
        if (page) pages.set(cmp, [...(pages.get(cmp) ?? []), page]);
      }
      // A worked example is what later judges a decode, so its bar is higher: every reading that printed examples
      // for the same register or command and left this one out counts against it (an example tied to another
      // mode is the usual case).
      if (pass === "examples" && key.startsWith("ex:")) {
        const source = key.split("|")[0];
        reporters = readings.filter((r) => [...(r.passes.get(pass)?.keys() ?? [])].some((k) => k.split("|")[0] === source)).length;
      }
      // "No start write is needed" is contradicted by every reading that names one.
      if (key === "start:none") reporters = readings.filter((r) => [...(r.passes.get(pass)?.keys() ?? [])].some((k) => k.startsWith("start:"))).length;
      candidates.sort((a, b) => b.supporters.length - a.supporters.length);
      const [top, second] = candidates;
      const winner = top.supporters.length >= 2 && top.supporters.length * 2 > reporters && (second?.supporters.length ?? 0) < 2 ? top : null;
      const cited = pages.get((winner ?? top).cmp) ?? [];
      const page = cited.length ? [...new Set(cited)].sort((a, b) => cited.filter((p) => p === b).length - cited.filter((p) => p === a).length || a - b)[0] : null;
      out.push({ pass, key, reporters, candidates, winner, contested: candidates.length > 1, page });
    }
  }
  return out;
}

/**
 * Facts that go into generated code or the sensor model through the call site in the text pipeline. Circuit facts
 * are read and voted on too, but the kit still takes its circuit from its own text readings.
 */
export function feedsCode(pass: string, key: string): boolean {
  if (pass === "identity") return key.startsWith("addr") || key === "lsb_first" || key === "register_width_bits";
  if (pass === "operation") return true; // delays, start writes, CRC
  if (pass === "measurements" || pass === "examples") return true;
  if (pass === "map") return key.startsWith("cmd:");
  return false;
}

/** Facts a run of the existing gate can decide: a measurement's decode is tested by the datasheet's worked examples. */
export const runCanJudge = (pass: string, key: string) => pass === "measurements" && key.startsWith("meas:");

/** Human form of a comparable value, for the table and the screen. */
export function show(key: string, cmp: string): string {
  if (!key.startsWith("meas:")) return cmp;
  const [bytes, lsbFirst, msb, lsb, signed, ...tail] = cmp.split("|");
  const unit = tail[0]?.startsWith("unit:") ? tail.shift()?.slice(5) : undefined;
  const conversion = tail.join("|");
  const how = conversion.startsWith("lin:") ? `x ${conversion.split(":")[1]} + ${conversion.split(":")[2]}` : `formula ${conversion.slice(2, 60)}`;
  return `${bytes} byte(s) ${lsbFirst === "true" ? "LSB first" : "MSB first"}, bits ${msb}..${lsb}, ${signed === "true" ? "signed" : "unsigned"}, ${how}${unit ? ` [${unit}]` : ""}`;
}
