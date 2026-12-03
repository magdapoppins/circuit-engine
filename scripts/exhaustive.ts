// Offline only: builds and executes trusted driver source from a stored kit.
import { readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { LibraryFile } from "../src/lib/driver/generate";
import type { Spec } from "../src/lib/driver/spec";
import { busFromCircuit, firmwareUse, specOnBus } from "../src/lib/kit/bus";
import { buildCircuit } from "../src/lib/kit/circuit";
import type { CircuitFacts } from "../src/lib/kit/facts";
import { plantDriverFaults } from "../src/lib/kit/mutants";
import { plantSignedShift, sanitizeDriver } from "../src/lib/kit/sanitize";

type Base = { spec: Spec; files: LibraryFile[]; circuit_facts: CircuitFacts | null };
export { decoderCases, runExhaustive } from "../src/lib/kit/exhaustive";
import { runExhaustive } from "../src/lib/kit/exhaustive";

function onKitBus({ spec, files, circuit_facts }: Base): Spec {
  return circuit_facts ? specOnBus(spec, busFromCircuit(buildCircuit(spec, circuit_facts), spec, firmwareUse(files))) : spec;
}

async function sanitizeKits(bases: Base[]) {
  const run = async (base: Base, label: string) => {
    const result = await sanitizeDriver(onKitBus(base), base.files);
    const prefix = `${base.spec.mpn} ${label} ASan/UBSan`;
    if (result.status === "finding") {
      const where = result.file ? `${result.file}:${result.line}` : "source location unavailable";
      console.log(`${prefix}: ${where}: ${result.diagnostic}`);
    } else if (result.status === "error") {
      console.error(`${prefix}: ${result.phase} error: ${result.reason}\n${result.log.slice(0, 4000)}`);
    } else console.log(`${prefix}: clean`);
    return result;
  };
  for (const base of bases) {
    if ((await run(base, "base")).status !== "clean") process.exitCode = 1;
  }
  for (const base of bases) {
    const result = await run({ ...base, files: plantSignedShift(base.files) }, "signed-shift mutant");
    if (result.status !== "finding" || result.sanitizer !== "ubsan" || !result.diagnostic.includes("shift") || result.file !== "DeviceX.cpp") {
      console.error(`${base.spec.mpn}: did not detect the planted signed shift`);
      process.exitCode = 1;
    }
  }
}

async function main() {
  const args = process.argv.slice(2);
  const sanitize = args.includes("--sanitize");
  const paths = args.filter(arg => arg !== "--sanitize");
  if (!paths.length || paths.some(arg => arg.startsWith("--"))) throw new Error("usage: exhaustive.ts [--sanitize] <kit directory or base.json> ...");
  const bases = paths.map(input => JSON.parse(readFileSync(resolve(basename(input) === "base.json" ? input : join(input, "base.json")), "utf8")) as Base);
  if (sanitize) return sanitizeKits(bases);
  for (const base of bases) {
    const { spec, files } = base;
    const mutant = plantDriverFaults(spec, files).planted.find(m => m.fault === "scale-x1.003");
    const run = (label: string, source: LibraryFile[]) => {
      const result = runExhaustive(onKitBus({ ...base, files: source }), source);
      for (const line of result.lines) console.log(`${spec.mpn} ${label} ${line}`);
      console.log(`  build ${result.buildMs.toFixed(1)} ms; run ${result.runMs.toFixed(1)} ms`);
      return result.pass;
    };
    if (!run("base", files)) process.exitCode = 1;
    if (!mutant) {
      console.error(`${spec.mpn}: could not plant scale-x1.003`);
      process.exitCode = 1;
    } else if (run(mutant.fault, mutant.files)) process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
}
