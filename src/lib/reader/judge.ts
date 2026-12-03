// The run as judge. When the readings leave several candidate values for a measurement's decode, each candidate
// is put into the spec, a driver is generated from that spec through the existing generator, and the EXISTING
// host gate (src/lib/driver/gate.ts hostTest: the driver against the sensor model on the fake bus) runs it. The
// candidate whose driver reproduces the datasheet's worked examples wins. Nothing of the gate is copied here.
//
// One generation per candidate and no repair round: a repair is shown the failing examples and could bend a wrong
// scale until it fits, which would make the examples worthless as a judge.
import { join } from "node:path";
import { hostTest, type HostResult } from "../driver/gate";
import { buildPrompt, parseFiles, REQUIRED_FILES, type Generate, type LibraryFile } from "../driver/generate";
import { buildSpec, type Spec } from "../driver/spec";
import type { VoteCandidate } from "./vote";

export interface JudgeRun {
  cmp: string;
  verdict: "reproduces" | "fails" | "no verdict";
  examples_passed: number;
  examples_total: number;
  detail: string;
  /** The worked examples of this measurement that the run decoded, as "raw 0x0C80 = 25 C". */
  examples: string[];
}

export interface JudgeOutcome {
  runs: JudgeRun[];
  /** The candidate kept, or null when the run cannot settle it. */
  winner: VoteCandidate | null;
  settled_by: "run" | "unsettled";
  decided_by: string;
}

export interface JudgeDeps {
  generate: Generate;
  workDir: string;
  /** The existing gate's host test; injectable for unit tests only. */
  host?: (dir: string, spec: Spec, files: LibraryFile[]) => Promise<HostResult>;
  log?: (line: string) => void;
}

/** Only the formula's wording differs: same bytes, bits and sign, non-linear on both sides. */
const sameButWording = (a: string, b: string) => {
  const [headA, tailA] = [a.split("|").slice(0, -1).join("|"), a.split("|").at(-1) ?? ""];
  const [headB, tailB] = [b.split("|").slice(0, -1).join("|"), b.split("|").at(-1) ?? ""];
  return headA === headB && tailA.startsWith("f:") && tailB.startsWith("f:");
};

export async function runCandidate(
  meta: { mpn: string; datasheet_url: string; fetched_at: string },
  settled: Map<string, unknown>,
  key: string,
  candidate: VoteCandidate,
  deps: JudgeDeps,
  label: string,
): Promise<JudgeRun> {
  const none = (detail: string): JudgeRun => ({ cmp: candidate.cmp, verdict: "no verdict", examples_passed: 0, examples_total: 0, detail, examples: [] });
  // buildSpec edits the map it is given, so every variant gets its own copy.
  const agreed = new Map(settled);
  agreed.set(key, candidate.value);
  const spec = buildSpec(meta, { agreed, disputed: [] });
  const source = key.slice(5).split("@")[0];
  const value = candidate.value as { source: { register?: number; command?: number[] }; byte_offset: number };
  const measurement = spec.measurements.find(
    (m) => m.byte_offset === value.byte_offset && JSON.stringify(m.source) === JSON.stringify(value.source),
  );
  if (!measurement) return none(`the candidate for ${source} did not make it into the spec`);
  const mine = spec.worked_examples.filter((e) => e.measurement_id === measurement.id);
  if (!mine.length) return none("no agreed worked example exercises this measurement");
  if (!mine.some((e) => e.expected_value !== 0)) return none("every worked example of this measurement is 0, which a broken decode also returns");

  const host = deps.host ?? hostTest;
  let last = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let files: LibraryFile[] = [];
    try {
      files = parseFiles(await deps.generate(buildPrompt(spec)));
    } catch (error) {
      last = `the generator failed: ${String(error).slice(0, 120)}`;
      continue;
    }
    if (REQUIRED_FILES.some((path) => !files.some((f) => f.path === path))) {
      last = "the generator did not return the library files";
      continue;
    }
    const result = await host(join(deps.workDir, `${label}-${attempt}`), spec, files);
    if (!result.built) {
      last = "the variant's driver did not compile against the fake bus";
      continue;
    }
    const ran = result.examples.filter((e) => e.measurement === measurement.id);
    if (ran.length !== mine.length) {
      last = "the host test did not report every example";
      continue;
    }
    const passed = ran.filter((e) => e.pass).length;
    const failed = ran.find((e) => !e.pass);
    return {
      cmp: candidate.cmp,
      verdict: passed === ran.length ? "reproduces" : "fails",
      examples_passed: passed,
      examples_total: ran.length,
      detail: failed ? `raw ${failed.raw}: driver gave ${failed.value ?? "no value"}, datasheet says ${failed.expected}` : `${passed} of ${ran.length} worked examples decoded`,
      examples: mine.map((e) => `raw ${e.raw_hex} = ${e.expected_value} ${e.unit}`),
    };
  }
  return none(last);
}

/**
 * Judges one contested measurement. `settled` holds every fact already agreed (including the worked examples);
 * the contested key is not in it.
 */
export async function judgeMeasurement(
  meta: { mpn: string; datasheet_url: string; fetched_at: string },
  settled: Map<string, unknown>,
  key: string,
  candidates: VoteCandidate[],
  deps: JudgeDeps,
): Promise<JudgeOutcome> {
  const tried = candidates.slice(0, 3);
  const safe = key.replace(/[^A-Za-z0-9]+/g, "_");
  const runs = await Promise.all(tried.map((candidate, index) => runCandidate(meta, settled, key, candidate, deps, `${safe}-c${index}`)));
  for (const run of runs) deps.log?.(`  judge ${key} candidate ${run.cmp}: ${run.verdict} (${run.detail})`);
  const passing = tried.filter((_, index) => runs[index].verdict === "reproduces");
  const examplesOf = (candidate: VoteCandidate) => runs[tried.indexOf(candidate)].examples;
  const quote = (candidate: VoteCandidate) => {
    const examples = examplesOf(candidate);
    return `${examples.slice(0, 2).join("; ")}${examples.length > 2 ? ` (and ${examples.length - 2} more)` : ""}`;
  };
  if (passing.length === 1) {
    return { runs, winner: passing[0], settled_by: "run", decided_by: `worked example ${quote(passing[0])}` };
  }
  if (passing.length > 1) {
    if (passing.every((c) => sameButWording(c.cmp, passing[0].cmp))) {
      return { runs, winner: passing[0], settled_by: "run", decided_by: `worked example ${quote(passing[0])}; ${passing.length} wordings of the formula all reproduce it` };
    }
    // The examples cannot tell these apart (signed against unsigned with only positive examples; byte order, which
    // the sensor model takes from the same candidate). A fact no run can settle stays disputed.
    return { runs, winner: null, settled_by: "unsettled", decided_by: `${passing.length} candidates reproduce the worked examples; the run cannot tell them apart` };
  }
  const why = runs.every((r) => r.verdict === "no verdict") ? runs[0]?.detail ?? "no run" : "no candidate reproduces the worked examples";
  return { runs, winner: null, settled_by: "unsettled", decided_by: why };
}
