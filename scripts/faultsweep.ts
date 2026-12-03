#!/usr/bin/env tsx
/** Offline fault sweep. It invokes the existing native gates; no provider, API or PlatformIO calls. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { hostTest } from "../src/lib/driver/gate";
import type { LibraryFile } from "../src/lib/driver/generate";
import type { Spec } from "../src/lib/driver/spec";
import { busFromCircuit, firmwareUse, specOnBus } from "../src/lib/kit/bus";
import { checkCircuit } from "../src/lib/kit/checks";
import type { Circuit } from "../src/lib/kit/circuit";
import { judgeExamples } from "../src/lib/kit/examplesGate";
import { firstContact } from "../src/lib/kit/gates";
import { applyBoardFaults, boardFaults, boardPairs, driverFaults } from "./faultsweep-model";

const PARTS = ["TMP117", "TMP1075", "INA226", "AS6221"] as const;
const PAIR_PART = "TMP117";
const STAGES = ["static", "nack", "contact_other", "examples", "not_caught", "native_error"] as const;
type Stage = typeof STAGES[number];
const newCounts = () => Object.fromEntries(STAGES.map((stage) => [stage, 0])) as Record<Stage, number>;
const sha256 = (contents: string) => createHash("sha256").update(contents).digest("hex");
const tool = (command: string, args: string[]) => execFileSync(command, args, { encoding: "utf8" }).trim();
const fixed = (value: number, precision: number) => Number(value.toFixed(precision));
const adapter = fileURLToPath(new URL("./faultsweep-cxx.py", import.meta.url));

interface Case {
  id: string;
  kind: string;
  circuit: Circuit;
  files: LibraryFile[];
}

async function runNative(test: Case, scratch: string, date: string, compiler: string) {
  const checks = checkCircuit(test.circuit).filter((check) => !check.pass).map(({ name }) => name);
  const bus = busFromCircuit(test.circuit, spec, firmwareUse(test.files));
  const onBus = specOnBus(spec, bus);
  process.env.HOST_CXX = compiler;
  process.env.FAULTSWEEP_ADDRESS = process.env.FIRSTACK_SWEEP_ADDRESS = String(onBus.i2c_addresses[0]);
  const contact = await firstContact(join(scratch, "contact"), spec, test.files, bus);
  const host = await hostTest(join(scratch, "host"), onBus, test.files);
  const data = await judgeExamples(spec, test.files, bus, host, contact.pass, date);
  const nack = contact.transactions.length > 0 && contact.transactions.every((tx) => !tx.ack);
  const contactCrash = !contact.built || contact.ended === "crashed or was killed" || /waits forever/.test(contact.ended);
  const formulaError = /whole-range formula check did not run/.test(data.reason);
  const nativeError = contactCrash || !host.built || !host.completed || formulaError;
  const stage: Stage = nativeError ? "native_error"
    : checks.length ? "static"
      : !contact.pass ? (nack ? "nack" : "contact_other")
        : !data.pass ? "examples" : "not_caught";
  const detail = nativeError ? [contact.log, host.log, data.reason].map((s) => s.slice(-750)).join("\n") : "";
  // Result details are for adapter parity checks only. The public receipt publishes no traces or raw readings.
  const comparable = { stage, checks, bus, contact: { pass: contact.pass, ended: contact.ended, transactions: contact.transactions },
    examples: host.examples, hostChecks: host.checks, examplesPass: data.pass, basis: data.basis, formula: data.formula_check };
  return { stage, checks, anyNack: nack, contactFailed: !contact.pass, examplesFailed: !data.pass, onBusAddress: onBus.i2c_addresses[0], detail, comparable };
}

function assessSurvivor(test: Case, original: Circuit, verdict: Awaited<ReturnType<typeof runNative>>) {
  const references = new Map(original.passives.map(({ ref, value }) => [ref, value]));
  const changedResistors = test.circuit.passives.filter(({ ref, value }) => references.get(ref) !== value);
  if ((test.kind === "pullup-value" || test.kind === "board-pair") && changedResistors.length &&
      test.circuit.passives.length === original.passives.length &&
      test.circuit.part.pins.every(({ net }, index) => net === original.part.pins[index].net) &&
      test.circuit.mcu.sda.gpio === original.mcu.sda.gpio && test.circuit.mcu.scl.gpio === original.mcu.scl.gpio) {
    return { classification: "model-equivalent", reason: "The changed resistance passes the gate’s fixed 100 kHz / assumed 100 pF range; the digital bus then models any present, in-range pull-up alike. This is not equivalence on hardware." };
  }
  if (test.kind === "strap" || test.kind === "board-pair") {
    return { classification: "gap", reason: `The wiring differs but the stored address lookup still attaches a responding sensor at 0x${verdict.onBusAddress.toString(16)}. Inspect the stored address table for ambiguous or unmapped strap facts.` };
  }
  return { classification: "gap", reason: "The changed code or wiring completed the native gate without a failing check; inspect this site against the exercised model paths before claiming it is equivalent." };
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  out: { type: "string", default: "out/faultsweep" },
  pairs: { type: "boolean", default: false },
  limit: { type: "string" },
  "verify-cache": { type: "boolean", default: false },
} });
const [kitDirArg] = positionals;
if (positionals.length !== 1 || !kitDirArg) {
  throw new Error("usage: pnpm exec tsx scripts/faultsweep.ts <stored-kit-dir> [--pairs] [--out DIR] [--limit N] [--verify-cache]");
}
const kitDir = resolve(kitDirArg);
const base = JSON.parse(readFileSync(join(kitDir, "base.json"), "utf8")) as {
  mpn: typeof PARTS[number]; spec: Spec; files: LibraryFile[]; driver_evidence?: { compiled?: boolean };
};
const { mpn, spec, files } = base;
if (!PARTS.includes(mpn) || (values.pairs && mpn !== PAIR_PART)) throw new Error(`Not in this experiment: ${mpn}${values.pairs ? " pairs" : ""}`);
const stored = JSON.parse(readFileSync(join(kitDir, "run/evidence.json"), "utf8")) as { mpn: string; proven: boolean; date: string; mutate?: string | null };
if (stored.mpn !== mpn || stored.proven !== true || stored.mutate || base.driver_evidence?.compiled !== true) {
  throw new Error(`${mpn}: expected an unmutated stored proven kit with a recorded ESP32 build`);
}
const circuit = JSON.parse(readFileSync(join(kitDir, "run/circuit.json"), "utf8")) as Circuit;
const board = boardFaults(circuit);
const driver = driverFaults(spec, files);
const pairs = values.pairs ? boardPairs(board.faults) : { pairs: [], incompatible: 0 };

async function main() {
  const all: Case[] = [
    ...board.faults.map((fault) => ({ id: fault.id, kind: fault.kind, circuit: applyBoardFaults(circuit, [fault]), files })),
    ...driver.faults.map((fault) => ({ id: fault.id, kind: fault.kind, circuit, files: fault.files })),
    ...pairs.pairs.map(([a, b]) => ({ id: `${a.id} + ${b.id}`, kind: "board-pair", circuit: applyBoardFaults(circuit, [a, b]), files })),
  ];
  if (new Set(all.map(({ id }) => id)).size !== all.length) throw new Error("Duplicate fault IDs");
  const limit = values.limit === undefined ? all.length : Number(values.limit);
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
  const cases = all.slice(0, limit);
  const scratch = mkdtempSync(join(tmpdir(), "firstack-faultsweep-"));
  const originalCompiler = process.env.HOST_CXX;
  const compiler = originalCompiler ?? "g++";
  const cache = join(scratch, "compiled");
  process.env.FAULTSWEEP_CXX = compiler;
  process.env.FAULTSWEEP_CACHE = cache;
  const started = Date.now();
  const matrix: Record<string, ReturnType<typeof newCounts>> = {};
  const survivors: { id: string; kind: string; classification: string; reason: string }[] = [];
  const alsoFailed = { static: 0, all_nack: 0, first_contact: 0, examples: 0 };
  const verifiedAddresses = new Set<number>();
  const errorRows: { id: string }[] = [];
  try {
    const baseline: Case = { id: "baseline", kind: "baseline", circuit, files };
    const control = await runNative(baseline, scratch, stored.date, adapter);
    if (control.stage !== "not_caught") {
      throw new Error(`${mpn} cached baseline failed (${control.stage}): ${control.checks.join(", ")}\n${control.detail}`);
    }
    const verify = async (test: Case, next: typeof control) => {
      const direct = await runNative(test, scratch, stored.date, compiler);
      if (JSON.stringify(direct.comparable) !== JSON.stringify(next.comparable)) throw new Error(`Cached adapter differed from the default gate on ${test.id}`);
      verifiedAddresses.add(next.onBusAddress);
    };
    if (values["verify-cache"]) await verify(baseline, control);
    console.log(`${mpn} baseline passed (${control.comparable.basis}); executing ${cases.length}/${all.length} cases`);
    for (const [index, test] of cases.entries()) {
      const verdict = await runNative(test, scratch, stored.date, adapter);
      if (values["verify-cache"] && test.files === files && !verifiedAddresses.has(verdict.onBusAddress)) await verify(test, verdict);
      (matrix[test.kind] ??= newCounts())[verdict.stage]++;
      alsoFailed.static += Number(verdict.checks.length > 0);
      alsoFailed.all_nack += Number(verdict.anyNack);
      alsoFailed.first_contact += Number(verdict.contactFailed);
      alsoFailed.examples += Number(verdict.examplesFailed);
      if (verdict.stage === "not_caught") survivors.push({ id: test.id, kind: test.kind, ...assessSurvivor(test, circuit, verdict) });
      if (verdict.stage === "native_error") {
        errorRows.push({ id: test.id });
        console.error(`${mpn} native error: ${test.id}\n${verdict.detail}`);
        if (errorRows.length === 3) throw new Error(`${mpn}: repeated native infrastructure errors; no score recorded`);
      }
      if ((index + 1) % 250 === 0) console.log(`${mpn}: ${index + 1}/${cases.length}`);
    }
    const ended = Date.now();
    const total = cases.length;
    const killed = total - survivors.length - errorRows.length;
    const elapsed = (ended - started) / 1000;
    const cachedEntries = { driver_objects: readdirSync(join(cache, "objects")).length, harness_binaries: readdirSync(join(cache, "binaries")).length };
    const driverVariants = 1 + cases.filter((test) => test.files !== files).length;
    if (!errorRows.length && cachedEntries.driver_objects !== driverVariants) {
      throw new Error(`Expected one native driver object per variant (${driverVariants}); got ${cachedEntries.driver_objects}`);
    }
    const receipt = {
      schema: 1,
      part: mpn,
      revision: tool("git", ["rev-parse", "HEAD"]),
      baseline: { stored_date: stored.date, spec_and_driver_sha256: sha256(JSON.stringify({ spec, files })),
        circuit_sha256: sha256(JSON.stringify(circuit)), native_examples_basis: control.comparable.basis,
        cache_parity_addresses: [...verifiedAddresses].sort((a, b) => a - b) },
      run: {
        node: hostname(), cpu: /^model name\s*:\s*(.+)$/m.exec(readFileSync("/proc/cpuinfo", "utf8"))?.[1] ?? "unknown",
        cpus: Number(process.env.SLURM_CPUS_PER_TASK ?? 1), gpu: "none", compiler: tool(compiler, ["--version"]).split("\n")[0],
        job: process.env.SLURM_JOB_ID ?? null, array_job: process.env.SLURM_ARRAY_JOB_ID ?? null, array_task: process.env.SLURM_ARRAY_TASK_ID ?? null,
        started_utc: new Date(started).toISOString(), ended_utc: new Date(ended).toISOString(),
        wall_seconds: fixed(elapsed, 3), mutants_per_second: fixed(total / Math.max(elapsed, 0.001), 2), cache: cachedEntries,
      },
      population: { complete: total === all.length, board_singles: board.faults.length, driver_singles: driver.faults.length,
        board_pairs: pairs.pairs.length, incompatible_pairs: pairs.incompatible, unchanged: board.unchanged, driver_sites: driver.sites },
      score: { total, rejected: killed, survived: survivors.length, errors: errorRows.length,
        percent: fixed(100 * killed / total, 2) },
      matrix,
      also_failed: alsoFailed,
      survivors,
      errors: errorRows,
    };
    if (killed + survivors.length + errorRows.length !== total) throw new Error("Inconsistent totals");
    const target = resolve(values.out!, `${mpn}.json`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify(receipt, null, 2)}\n`, { flag: "wx" });
    console.log(`${mpn}: ${killed}/${total} rejected; ${survivors.length} survived; ${errorRows.length} errors; ${receipt.run.wall_seconds} s; ${receipt.run.mutants_per_second} mutants/s`);
    if (errorRows.length) process.exitCode = 1;
  } finally {
    if (originalCompiler) process.env.HOST_CXX = originalCompiler;
    else delete process.env.HOST_CXX;
    delete process.env.FIRSTACK_SWEEP_ADDRESS;
    delete process.env.FAULTSWEEP_ADDRESS;
    delete process.env.FAULTSWEEP_CXX;
    delete process.env.FAULTSWEEP_CACHE;
    rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
