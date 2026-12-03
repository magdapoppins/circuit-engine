// Offline timing of one stored attempt; never calls a model or data provider.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PASSES } from "../src/lib/driver/extract";
import { hostTest, pioBuild } from "../src/lib/driver/gate";
import type { LibraryFile } from "../src/lib/driver/generate";
import { agree, buildSpec, type Spec } from "../src/lib/driver/spec";
import { busFromCircuit, firmwareUse, specOnBus } from "../src/lib/kit/bus";
import { buildCircuit } from "../src/lib/kit/circuit";
import { judgeExamples } from "../src/lib/kit/examplesGate";
import type { CircuitFacts } from "../src/lib/kit/facts";
import { firstContact, scoreDriverMutations } from "../src/lib/kit/gates";
import { parallelStages } from "../src/lib/run-stage";

async function main() {
  const [baseArg, ...flags] = process.argv.slice(2);
  if (!baseArg || flags.some((flag) => flag !== "--pio")) throw new Error("usage: pnpm exec tsx scripts/perf-replay.ts /path/to/kit/PART/base.json [--pio]");
  const path = resolve(baseArg);
  const work = mkdtempSync(join(tmpdir(), "firstack-perf-"));
  const wall = performance.now();
  const stage = async <T>(name: string, fn: () => T | Promise<T>) => {
    const start = performance.now();
    const at = new Date().toISOString();
    try { return await fn(); }
    finally { console.log(`${at} ${new Date().toISOString()} ${name} ${(performance.now() - start).toFixed(1)} ms`); }
  };
  try {
    const { entry, raw } = await stage("fetch (local corpus files)", () => {
      const entry = JSON.parse(readFileSync(path, "utf8")) as { mpn: string; spec: Spec; files: LibraryFile[]; circuit_facts: CircuitFacts; driver_evidence: { compiled: boolean } };
      const raw = JSON.parse(readFileSync(resolve(path, "../../_driver", entry.mpn, "raw-runs.json"), "utf8")) as { pass: string; structured: Record<string, unknown> }[];
      return { entry, raw };
    });
    await stage("extract (normalize stored readings)", () => {
      const votes = PASSES.map((pass) => agree(raw.filter((row) => row.pass === pass.name).map((row) => pass.facts(row.structured))));
      const agreed = new Map(votes.flatMap((vote) => [...vote.agreed]));
      const rebuilt = buildSpec(entry.spec, { agreed, disputed: votes.flatMap((vote) => vote.disputed) });
      if (!rebuilt) throw new Error("stored readings did not produce a spec");
    });
    const files = await stage("generate (materialize stored sources; no inference)", () => structuredClone(entry.files));
    const replayEsp32 = flags.includes("--pio");
    if (!replayEsp32) console.log("compile ESP32: skipped, using stored outcome for mutation scoring only");
    const spec = entry.spec; // Match the exact prior proof input, not a reconstruction made under newer code.
    const circuit = buildCircuit(spec, entry.circuit_facts);
    const bus = busFromCircuit(circuit, spec, firmwareUse(files));
    const [compiled, host, contact] = await parallelStages(
      async () => {
        if (!replayEsp32) return entry.driver_evidence.compiled;
        const result = await stage("compile ESP32", () => pioBuild(join(work, "pio"), files));
        if (!result.ok) throw new Error(`PlatformIO build failed: ${result.log.slice(-1000)}`);
        return result.ok;
      },
      () => stage("compile host + native examples", () => hostTest(join(work, "host"), specOnBus(spec, bus), files)),
      () => stage("gate (native sketch first contact)", () => firstContact(join(work, "contact"), spec, files, bus)),
    );
    const examples = await judgeExamples(spec, files, bus, host, contact.pass, "offline replay");
    const score = await stage("mutation (native results only)", () => scoreDriverMutations({ dir: join(work, "mutants"), spec, circuit, files, contact, host, compiled }));
    console.log(`offline ${entry.mpn}: contact=${contact.pass}, examples=${examples.pass}, rejected=${score.mutation_score.rejected}/${score.mutation_score.planted}; ${(performance.now() - wall).toFixed(1)} ms total`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
