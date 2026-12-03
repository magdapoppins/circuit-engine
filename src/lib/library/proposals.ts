// Corrections to one fact, proposed by a user. A proposal is stored beside the kit store
// (<out>/library/proposals.json) and is NEVER applied to the agreed facts. "Re-check with this correction" copies
// the stored kit into a sandbox directory, changes that one fact in the copy, and runs the same gate there:
// the sensor model is then built from the corrected reading while the driver stays as generated.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeName, type Evidence as DriverEvidence } from "../driver/run";
import type { AtoResult } from "../kit/gates";
import type { Spec } from "../driver/spec";
import type { CircuitFacts } from "../kit/facts";
import { normaliseMpn, runKit, type KitRun } from "../kit/kit";
import { isCorrectableKey } from "./facts";
import type { Proposal, ProposalRecheck } from "./types";

const file = () => join(process.env.KIT_OUT_ROOT || join(process.cwd(), "out"), "library", "proposals.json");

function readAll(): Proposal[] {
  try {
    const parsed: unknown = existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : [];
    return Array.isArray(parsed) ? (parsed as Proposal[]) : [];
  } catch {
    return [];
  }
}

function writeAll(proposals: Proposal[]) {
  mkdirSync(dirname(file()), { recursive: true });
  const temp = `${file()}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temp, JSON.stringify(proposals, null, 1));
  renameSync(temp, file());
}

export const listProposals = (mpn: string): Proposal[] => readAll().filter((proposal) => proposal.mpn === normaliseMpn(mpn)).sort((a, b) => b.created_at.localeCompare(a.created_at));
export const getProposal = (id: string): Proposal | null => readAll().find((proposal) => proposal.id === id) ?? null;

export interface ProposalInput {
  mpn: string;
  fact_key: string;
  current: string;
  proposed: string;
  source_url: string;
  page?: string | null;
  note?: string | null;
}

export function addProposal(input: ProposalInput): Proposal {
  const proposal: Proposal = {
    id: `prop_${randomBytes(8).toString("hex")}`, mpn: normaliseMpn(input.mpn), fact_key: input.fact_key, current: input.current, proposed: input.proposed.trim().slice(0, 200),
    source_url: input.source_url.trim().slice(0, 500), page: input.page?.trim().slice(0, 40) || null, note: input.note?.trim().slice(0, 500) || null,
    created_at: new Date().toISOString(), status: "proposed", recheck: null,
  };
  writeAll([...readAll(), proposal]);
  return proposal;
}

function saveRecheck(id: string, recheck: ProposalRecheck): Proposal | null {
  const all = readAll();
  const index = all.findIndex((proposal) => proposal.id === id);
  if (index < 0) return null;
  all[index] = { ...all[index], recheck };
  writeAll(all);
  return all[index];
}

// ---------- applying one correction to a COPY of the readings ----------

const numberOf = (text: string): number | null => {
  const cleaned = text.trim().replace(",", ".");
  const value = /^0x[0-9a-f]+$/i.test(cleaned) ? parseInt(cleaned, 16) : Number(/^-?\d+(\.\d+)?(e-?\d+)?/i.exec(cleaned)?.[0] ?? NaN);
  return Number.isFinite(value) ? value : null;
};

export interface Corrected {
  spec: Spec;
  circuit_facts: CircuitFacts | null;
  /** What changed, in words. */
  change: string;
}

/**
 * The readings with one fact replaced. Returns a reason (string) when the fact is not one a run can judge or the
 * value cannot be read as a number. The inputs are not modified.
 */
export function applyCorrection(spec: Spec, circuitFacts: CircuitFacts | null, key: string, value: string): Corrected | string {
  if (!isCorrectableKey(key)) return "the gate does not exercise this fact, so a run cannot judge a correction to it; the proposal stays stored for a person to review";
  const n = numberOf(value);
  if (n === null) return `"${value}" is not a number the run can use`;
  const next: Spec = structuredClone(spec);
  const circuit: CircuitFacts | null = circuitFacts ? structuredClone(circuitFacts) : null;
  const done = (change: string): Corrected => ({ spec: next, circuit_facts: circuit, change });
  let match: RegExpExecArray | null;
  if ((match = /^meas:([^:]+):(scale|offset)$/.exec(key))) {
    const m = next.measurements.find((measurement) => measurement.id === match![1]);
    if (!m || !m.conversion.linear) return "this measurement has no linear conversion in the stored reading";
    if (match[2] === "scale") {
      if (n === 0) return "a scale of 0 is not a conversion";
      const before = m.conversion.scale_numerator / m.conversion.scale_denominator;
      m.conversion = { ...m.conversion, scale_numerator: n, scale_denominator: 1 };
      return done(`${m.id} scale per count ${before} -> ${n}`);
    }
    const before = m.conversion.offset;
    m.conversion = { ...m.conversion, offset: n };
    return done(`${m.id} offset ${before} -> ${n}`);
  }
  if ((match = /^example:(\d+)$/.exec(key))) {
    const example = next.worked_examples[Number(match[1])];
    if (!example) return "no such printed example in the stored reading";
    const before = example.expected_value;
    example.expected_value = n;
    return done(`printed example ${example.raw_hex} ${before} -> ${n}`);
  }
  if ((match = /^supply:(min|max)$/.exec(key))) {
    const field = match[1] === "min" ? "min_v" : "max_v";
    const before = next.supply[field];
    next.supply[field] = n;
    for (const pin of circuit?.supply ?? []) pin[field] = n;
    return done(`supply ${match[1]}imum ${before} V -> ${n} V`);
  }
  if ((match = /^timing:(conversion|power_up)$/.exec(key))) {
    const field = match[1] === "conversion" ? "conversion_time_ms" : "power_up_ms";
    const before = next.timings[field];
    next.timings[field] = n;
    return done(`${match[1].replace("_", "-")} time ${before} ms -> ${n} ms`);
  }
  if ((match = /^address:(\d+)$/.exec(key))) {
    const row = circuit?.address_table[Number(match[1])];
    if (!circuit || !row) return "no such address row in the stored reading";
    if (!Number.isInteger(n) || n < 0x08 || n > 0x77) return "an I2C address is between 0x08 and 0x77";
    const before = row.address;
    row.address = n;
    next.i2c_addresses = [...new Set(circuit.address_table.map((r) => r.address))];
    return done(`address row ${match[1]} 0x${before.toString(16)} -> 0x${n.toString(16)}`);
  }
  if (key === "circuit:pullup_ohm") {
    if (!circuit) return "no circuit reading is stored";
    const before = circuit.pullup_ohm;
    circuit.pullup_ohm = n;
    return done(`pull-up ${before} ohm -> ${n} ohm`);
  }
  return "the gate does not exercise this fact";
}

// ---------- the sandboxed run ----------

export interface SandboxKit {
  mpn: string;
  spec: Spec | null;
  circuit_facts: CircuitFacts | null;
  files: { path: string; content: string }[];
  driverBuild: DriverEvidence | null;
  atoCache: { text: string; result: AtoResult } | null;
}

type Run = typeof runKit;

async function runIn(sandbox: string, name: string, kit: SandboxKit, spec: Spec, circuitFacts: CircuitFacts | null, run: Run): Promise<KitRun> {
  const outRoot = join(sandbox, name);
  const dir = join(outRoot, safeName(kit.mpn));
  mkdirSync(dir, { recursive: true });
  // Reuse only the recorded ESP32 build of these unchanged driver files and any exact-text circuit compile.
  writeFileSync(join(dir, "base.json"), JSON.stringify({
    mpn: kit.mpn, spec, files: kit.files, driver_evidence: kit.driverBuild, driver_dir: join(outRoot, "_driver", safeName(kit.mpn)),
    circuit_facts: circuitFacts, circuit_error: null, seconds: { driver: 0, circuit_facts: 0 }, keenable_usd: { driver: 0, circuit: 0 }, ato_cache: kit.atoCache,
  }));
  return run(kit.mpn, { outRoot, strength: false });
}

/**
 * Runs the gate twice in a throwaway directory: the stored kit as it is (baseline) and with the proposal's
 * fact corrected. Stores the outcome on the proposal. The kit store is not touched.
 */
export async function recheckProposal(proposal: Proposal, kit: SandboxKit, run: Run = runKit): Promise<Proposal> {
  const at = new Date().toISOString();
  const cannot = (detail: string) => saveRecheck(proposal.id, { at, outcome: "cannot judge", detail, baseline: null, corrected: null }) ?? proposal;
  if (!kit.spec || !kit.files.length || !kit.circuit_facts) return cannot("No stored kit with a driver and a circuit reading exists for this part, so there is nothing to run.");
  if (!kit.driverBuild?.compiled) return cannot("There is no successful ESP32 build recorded for these driver files.");
  const corrected = applyCorrection(kit.spec, kit.circuit_facts, proposal.fact_key, proposal.proposed);
  if (typeof corrected === "string") return cannot(corrected);
  const sandbox = mkdtempSync(join(tmpdir(), "firstack-recheck-"));
  try {
    const baseline = await runIn(sandbox, "baseline", kit, kit.spec, kit.circuit_facts, run);
    const changed = await runIn(sandbox, "corrected", kit, corrected.spec, corrected.circuit_facts, run);
    const view = (result: KitRun) => ({ proven: result.proven, verdict: result.evidence.verdict.slice(0, 400) });
    const examples = { passed: changed.gate.examples.passed, total: changed.gate.examples.total };
    if (!baseline.proven)
      return saveRecheck(proposal.id, { at, outcome: "cannot judge", detail: `The stored kit does not pass in the sandbox even without the correction (${baseline.evidence.verdict.slice(0, 200)}), so the correction cannot be judged by a run.`, baseline: view(baseline), corrected: { ...view(changed), examples } }) ?? proposal;
    return saveRecheck(proposal.id, {
      at,
      outcome: changed.proven ? "still passes" : "no longer passes",
      detail: changed.proven
        ? `With ${corrected.change}, the stored driver still passes the gate in a sandboxed run. The run does not tell the two values apart; the agreed fact is unchanged.`
        : `With ${corrected.change}, the stored driver no longer passes: ${changed.evidence.verdict.slice(0, 240)}. Driver and correction disagree; the agreed fact is unchanged until a person reviews the source.`,
      baseline: view(baseline),
      corrected: { ...view(changed), examples },
    }) ?? proposal;
  } catch (error) {
    return cannot(`The sandboxed run could not be made: ${error instanceof Error ? error.message : String(error)}`.slice(0, 400));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
