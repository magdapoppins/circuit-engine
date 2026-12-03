// The two executed gates that are new with the kit:
//  - atoGate: the circuit's atopile text through the public `ato` CLI (signed out) and atopile's open-source solver;
//  - firstContact: the generated example sketch itself (setup() + loop()) on the bus the circuit configures.
// The datasheet examples run through the existing driver gate (src/lib/driver/gate.ts hostTest) on the same bus.
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hostTest, type HostResult } from "../driver/gate";
import type { LibraryFile } from "../driver/generate";
import { deviceTiming, hostTestFiles } from "../driver/model";
import { hex, type Spec } from "../driver/spec";
import { parallelStages } from "../run-stage";
import { runTool } from "../run-tool";
import { busFromCircuit, explainSilence, firmwareUse, specOnBus, type BusConfig } from "./bus";

import type { Check } from "./checks";
import type { Circuit } from "./circuit";
import { datasheetRevision } from "./model";
import { plantDriverFaults } from "./mutants";

function writeAll(dir: string, files: { path: string; content: string }[]) {
  for (const file of files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

// ---------- atopile ----------

export interface AtoResult {
  /** null = the ato CLI is not installed here; the circuit was not compiled. */
  pass: boolean | null;
  installed: boolean;
  stages_passed: string[];
  stage_failed: string[];
  /** "ok" | "contradiction" | null (solver not available). */
  solver: string | null;
  detail: string;
  seconds: number;
}

const SOLVER_GATE = join(dirname(fileURLToPath(import.meta.url)), "solver_gate.py");
const ATO_PYTHON = process.env.ATO_PYTHON || join(homedir(), ".local/share/uv/tools/atopile/bin/python");

/**
 * `ato build` signed out runs its stages up to "Picking parts", which needs an account: that stage failing is
 * expected and is not counted. The CLI does not evaluate `assert` signed out, so atopile's own solver is run
 * locally on the voltage / resistance / capacitance parameters (solver_gate.py, from the circuit prototype).
 */
export async function atoGate(dir: string, ato: string): Promise<AtoResult> {
  rmSync(dir, { recursive: true, force: true });
  writeAll(dir, [
    { path: "ato.yaml", content: 'requires-atopile: "^0.15.0"\npaths:\n  src: ./\n  layout: ./layouts\nbuilds:\n  default:\n    entry: kit.ato:Example\n' },
    { path: "kit.ato", content: ato },
    { path: "layouts/.keep", content: "" },
  ]);
  const cli = await runTool("compile circuit", process.env.ATO_CMD || "ato", ["build", "kit.ato:Example"], { cwd: dir, timeoutMs: 120_000 });
  if (cli.missing) return { pass: null, installed: false, stages_passed: [], stage_failed: [], solver: null, detail: "the ato CLI is not installed on this machine: the circuit text was not compiled", seconds: cli.seconds };
  const stages = [...cli.output.matchAll(/([✓✗]) ([A-Za-z ]+?) \[/g)].map((m) => ({ ok: m[1] === "✓", name: m[2].trim() })).filter((s) => s.name !== "default");
  const passed = stages.filter((s) => s.ok).map((s) => s.name);
  const failed = stages.filter((s) => !s.ok).map((s) => s.name);
  const cliOk = passed.includes("Verify electrical design") && failed.every((name) => name === "Picking parts");
  const error = /Errors \(\d+\):\s*\n│\s+(.+?)\s+│/.exec(cli.output)?.[1] ?? "";

  let solver: string | null = null;
  let solverError = "";
  let solverSeconds = 0;
  if (existsSync(ATO_PYTHON) && existsSync(SOLVER_GATE)) {
    const solved = await runTool("solve circuit constraints", ATO_PYTHON, [SOLVER_GATE, dir, "kit.ato:Example"], { timeoutMs: 120_000 });
    solverSeconds = solved.seconds;
    const line = solved.output.split("\n").find((l) => l.startsWith("GATE "));
    try {
      const parsed = JSON.parse(line?.slice(5) ?? "") as { solver: string | null; error: string | null };
      solver = parsed.solver;
      solverError = parsed.error ?? "";
    } catch {
      solverError = solved.output.slice(-300);
    }
  }
  const pass = cliOk && (solver === null ? true : solver === "ok");
  const detail = !cliOk
    ? `ato build failed at ${failed.filter((n) => n !== "Picking parts").join(", ") || "an early stage"}${error ? `: ${error}` : ""}`
    : solver === "contradiction"
      ? `atopile's solver found a contradiction: ${solverError.replace(/\s+/g, " ").slice(0, 240)}`
      : `ato build: ${passed.length} stages passed up to the sign-in-gated part picker${solver === "ok" ? "; atopile's solver finds the supply assertion satisfiable" : "; solver not run"}`;
  return { pass, installed: true, stages_passed: passed, stage_failed: failed, solver, detail, seconds: cli.seconds + solverSeconds };
}

// ---------- first contact ----------

export interface Transaction {
  direction: "W" | "R";
  address: number;
  ack: boolean;
  bytes: string;
}

export interface ContactResult {
  pass: boolean;
  reason: string;
  built: boolean;
  /** How the sketch run ended. */
  ended: string;
  transactions: Transaction[];
  /** Addresses the firmware addressed, in order of first use. */
  tried: number[];
  model_notes: string[];
  log: string;
  seconds: number;
}

const CONTACT_MAIN = (attach: string, raws: string[], cold: boolean) => `// First contact: the generated example sketch, unchanged, on the bus the circuit configures.
#define main kit_harness_main
#include "test_main.cpp"
#undef main
#include <csignal>
#include <unistd.h>
#include "sketch.inc"

static Model *kit_model = nullptr;
static void kit_dump(const char *how) {
  printf("CONTACT end %s\\n", how);
  printf("CONTACT measurements %d\\n", kit_model ? kit_model->measurement_reads : 0);
  for (auto &t : Wire.trace) printf("CONTACT bus %s\\n", t.c_str());
  if (kit_model) for (auto &n : kit_model->notes) printf("CONTACT note %s\\n", n.c_str());
  printf("CONTACT done\\n");
  fflush(stdout);
}
static void kit_alarm(int) { kit_dump("stopped after 2 s: the sketch waits forever"); _exit(0); }

int main() {
  static Model m;
  kit_model = &m;
  build_model(m);
  Wire.reset();
  Wire.devices[${attach}] = &m;
  g_now_us = ${cold ? 0 : 60000000}ULL;
  m.last_config_write = m.power_us;
${raws.join("\n")}
  m.load();
  signal(SIGALRM, kit_alarm);
  alarm(2);
  setup();
  loop();
  loop();
  kit_dump("setup() and two loop() passes ran");
  return 0;
}
`;

const pick = (files: LibraryFile[], path: string) => files.find((f) => f.path === path)?.content ?? "";

/** Runs the example sketch on the circuit's bus and reads the bus trace: did the part answer with data? */
export async function firstContact(dir: string, spec: Spec, files: LibraryFile[], bus: BusConfig): Promise<ContactResult> {
  rmSync(dir, { recursive: true, force: true });
  const onBus = specOnBus(spec, bus);
  const plan = hostTestFiles(onBus, { sketchOnly: true });
  const raws: string[] = [];
  spec.measurements.forEach((m, index) => {
    // A mid-range worked example is what the part "measures" during the sketch run.
    const own = spec.worked_examples.filter((e) => e.measurement_id === m.id).sort((a, b) => a.expected_value - b.expected_value);
    const example = own.filter((e) => e.expected_value !== 0)[Math.floor(own.filter((e) => e.expected_value !== 0).length / 2)] ?? own[0];
    if (example) raws.push(`  m.meas[${index}].raw = 0x${example.raw.toString(16)}ULL;  // ${m.id}: datasheet example ${example.raw_hex} = ${example.expected_value}`);
  });
  writeAll(dir, [
    ...plan.files,
    { path: "DeviceX.h", content: pick(files, "DeviceX.h") },
    { path: "DeviceX.cpp", content: pick(files, "DeviceX.cpp") },
    { path: "sketch.inc", content: pick(files, "examples/Basic/Basic.ino") },
    { path: "contact_main.cpp", content: CONTACT_MAIN(`0x${onBus.i2c_addresses[0].toString(16)}`, raws, !!deviceTiming(spec)) },
  ]);
  const compile = await runTool(
    "compile host sketch", process.env.HOST_CXX || "g++",
    ["-std=c++17", "-O1", "-w", "-fmax-errors=10", "-I", dir, join(dir, "DeviceX.cpp"), join(dir, "contact_main.cpp"), "-o", join(dir, "contact")],
    { timeoutMs: 120_000 },
  );
  const empty = { transactions: [], tried: [], model_notes: [] };
  if (compile.code !== 0)
    return { pass: false, reason: "the example sketch does not build against the native sensor model", built: false, ended: "not built", ...empty, log: compile.output.slice(0, 4000), seconds: compile.seconds };
  const ran = await runTool("run native sketch", join(dir, "contact"), [], { cwd: dir, timeoutMs: 15_000 });
  const lines = ran.output.split("\n");
  const transactions: Transaction[] = [];
  for (const line of lines) {
    const match = /^CONTACT bus .*\b(W|R) addr 0x([0-9A-Fa-f]+) (ACK|NACK)\s*(.*)$/.exec(line);
    if (match) transactions.push({ direction: match[1] as "W" | "R", address: parseInt(match[2], 16), ack: match[3] === "ACK", bytes: match[4].trim() });
  }
  const tried = [...new Set(transactions.map((t) => t.address))];
  const model_notes = lines.filter((l) => l.startsWith("CONTACT note ")).map((l) => l.slice(13));
  const ended = lines.find((l) => l.startsWith("CONTACT end "))?.slice(12) ?? "crashed or was killed";
  const finished = lines.includes("CONTACT done");
  const base = { built: true, ended, transactions, tried, model_notes, log: ran.output.slice(0, 6000), seconds: compile.seconds + ran.seconds };
  if (!finished) return { ...base, pass: false, reason: "the example sketch crashed on the native sensor model" };
  const data = transactions.find((t) => t.direction === "R" && t.ack && t.bytes && t.address === bus.address);
  const measured = lines.some(line => /^CONTACT measurements [1-9]\d*$/.test(line));
  if (bus.device_answers && data && measured)
    return { ...base, pass: true, reason: `the example sketch reached the part at ${hex(bus.address!)} (${bus.straps}) on GPIO${bus.firmware.sda_gpio}/GPIO${bus.firmware.scl_gpio} and read ${data.bytes.split(/\s+/).length} byte(s) back` };
  const acked = transactions.some((t) => t.ack);
  const reason = !acked ? explainSilence(bus, tried) : `the part acknowledged at ${hex(bus.address ?? 0)} but the sketch never got data from it${model_notes.length ? ` (${model_notes[0]})` : ""}`;
  return { ...base, pass: false, reason };
}


export interface MutationScore {
  planted: number;
  rejected: number;
  survivors: { fault: string; why_it_survived: string }[];
}

type EvidenceInput = {
  /** Absolute directory exclusive to this job. No mutant writes into the base kit. */
  dir: string;
  spec: Spec;
  circuit: Circuit | null;
  files: LibraryFile[];
  contact: ContactResult | null;
  host: HostResult;
  compiled: boolean;
  checks?: readonly Check[];
};

/** A red baseline is not evidence that a mutation was detected. Credit only new behavior failures. */
export function mutationRegression(baseline: HostResult, changed: HostResult): string | null {
  if (!baseline.completed || !changed.completed) return null;
  const regression = changed.checks.find(c => !c.pass && baseline.checks.some(b => b.name === c.name && b.pass));
  if (regression) return `${regression.name}: ${regression.detail}`;
  const example = changed.examples.find(e => !e.pass && baseline.examples.some(b => b.index === e.index && b.pass));
  return example ? `printed example ${example.measurement} ${example.raw}: expected ${example.expected}, got ${example.value ?? "no value"}` : null;
}

/** Score the same executed gates with the circuit held constant. No bearing on the original verdict. */
export async function scoreDriverMutations({ dir, spec, circuit, files, contact, host, compiled }: EvidenceInput) {
  const { planted, unplanted } = plantDriverFaults(spec, files);
  const mutation_score: MutationScore = { planted: planted.length, rejected: 0, survivors: [] };
  const mutation_rejections: { fault: string; reason: string }[] = [];
  const outcomes = await parallelStages(...planted.map((mutant, index) => async () => {
    const path = join(dir, `driver-fault-${index}`);
    const bus = circuit ? busFromCircuit(circuit, spec, firmwareUse(mutant.files)) : null;
    const changed = await hostTest(join(path, "host"), bus ? specOnBus(spec, bus) : spec, mutant.files);
    let reason = compiled ? mutationRegression(host, changed) : null;
    if (!reason && compiled && contact?.pass && bus) {
      const next = await firstContact(join(path, "contact"), spec, mutant.files, bus);
      if (next.built && !next.pass && next.ended !== "crashed or was killed" && next.tried.length > 0) reason = `first contact: ${next.reason}`;
    }
    return { mutant, changed, reason };
  }));
  // Preserve the planting order even when native builds finish out of order.
  for (const { mutant, changed, reason } of outcomes) {
    if (reason) {
      mutation_score.rejected++;
      mutation_rejections.push({ fault: mutant.fault, reason });
    } else mutation_score.survivors.push({
      fault: mutant.fault,
      why_it_survived: !compiled ? "The base PlatformIO build was not proven; no behavioral rejection credited."
        : !changed.completed ? "The native mutation run did not complete; no behavioral rejection credited."
          : (contact !== null && !contact.pass) || !host.completed || host.checks.some(c => !c.pass) || host.examples.some(e => !e.pass)
            ? "No new failure in a check that passed on the base driver; a baseline failure can mask this fault."
            : "The checks did not distinguish the change on the modeled path.",
    });
  }
  return { mutation_score, mutation_rejections, mutation_unplanted: unplanted };
}

export function timingFacts(spec: Spec) {
  const timing = deviceTiming(spec);
  const unclassified = (legacy: number | null) => ({ typical_ms: null, maximum_ms: null, unclassified_ms: legacy });
  return {
    power_up: timing?.power_up ?? unclassified(spec.timings.power_up_ms),
    conversion: timing?.conversion ?? unclassified(spec.timings.conversion_time_ms),
    reset_to_adc: timing?.reset_to_adc ?? null,
    commands: spec.commands.map(command => ({
      code: command.code,
      name: command.name,
      ...(timing?.commands?.[command.code.reduce((acc, byte) => acc * 256 + byte, 0)] ?? unclassified(command.max_duration_ms)),
    })),
  };
}

export async function collectGateEvidence(input: EvidenceInput) {
  const [scores, datasheet_read] = await Promise.all([scoreDriverMutations(input), datasheetRevision(input.spec)]);
  const pinsUnchecked = !input.checks || input.checks.some(c => c.detail.includes("pin numbers not checked"));
  const citedRevision = (revision: string | null, date: string | null) => [revision, date].filter(Boolean).join(", ");
  const newer = datasheet_read.newer
    ? `The maker PDF is newer (${citedRevision(datasheet_read.canonical_revision, datasheet_read.canonical_date)}; read ${citedRevision(datasheet_read.read_revision, datasheet_read.read_date)}).`
    : "";
  const verdict_note = [pinsUnchecked ? "pin numbers not checked." : "", newer].filter(Boolean).join(" ");
  return { ...scores, datasheet_read, timing_facts: timingFacts(input.spec), verdict_note };
}
