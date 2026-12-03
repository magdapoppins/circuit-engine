// Offline measurements from finished kit base.json files or driver run directories; never regenerates them.
// pnpm exec tsx scripts/mutation-score.ts [--verify-compile] [--check-revision] path [...]
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { decide, hostTest, pioBuild } from "../src/lib/driver/gate";
import type { LibraryFile } from "../src/lib/driver/generate";
import type { Spec } from "../src/lib/driver/spec";
import { busFromCircuit, firmwareUse, specOnBus } from "../src/lib/kit/bus";
import { checkCircuit } from "../src/lib/kit/checks";
import { buildCircuit } from "../src/lib/kit/circuit";
import type { CircuitFacts } from "../src/lib/kit/facts";
import { firstContact, scoreDriverMutations, timingFacts } from "../src/lib/kit/gates";
import { datasheetRevision } from "../src/lib/kit/model";
import { plantDriverFaults } from "../src/lib/kit/mutants";

type Base = {
  spec: Spec;
  circuit_facts: CircuitFacts | null;
  files: LibraryFile[];
  driver_evidence: { compiled: boolean };
};

const read = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
function load(path: string): Base {
  const base = basename(path) === "base.json" ? path : join(path, "base.json");
  if (existsSync(base)) return read<Base>(base);
  return {
    spec: read<Spec>(join(path, "spec.json")),
    circuit_facts: null,
    driver_evidence: read<Base["driver_evidence"]>(join(path, "evidence.json")),
    files: ["DeviceX.h", "DeviceX.cpp", "examples/Basic/Basic.ino", "README.md"].map(pathInLibrary => ({
      path: pathInLibrary,
      content: readFileSync(join(path, "library", pathInLibrary), "utf8"),
    })),
  };
}

async function main() {
  const inputs = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
  if (!inputs.length) throw new Error("usage: mutation-score.ts [--verify-compile] [--check-revision] <kit directory or driver-run directory> ...");
  for (const [index, input] of inputs.entries()) {
    const { spec, files, circuit_facts, driver_evidence } = load(resolve(input));
    const dir = mkdtempSync(join(tmpdir(), "firstack-mutation-"));
    try {
      const circuit = circuit_facts ? buildCircuit(spec, circuit_facts) : null;
      const bus = circuit ? busFromCircuit(circuit, spec, firmwareUse(files)) : null;
      const [host, contact] = await Promise.all([
        hostTest(join(dir, "baseline-host"), bus ? specOnBus(spec, bus) : spec, files),
        bus ? firstContact(join(dir, "baseline-contact"), spec, files, bus) : null,
      ]);
      const compiled = driver_evidence.compiled === true;
      const decision = decide({ spec, filesOk: true, host, date: spec.fetched_at.slice(0, 10), build: { ok: compiled, log: "", seconds: 0 } });
      const result = await scoreDriverMutations({ dir, spec, circuit, files, host, contact, compiled });
      let esp32_counterexample = null;
      if (process.argv.includes("--verify-compile") && index === 0) {
        const scale = plantDriverFaults(spec, files).planted.find(m => m.fault === "scale-x1.003");
        const rejection = result.mutation_rejections.find(m => m.fault === scale?.fault);
        if (scale && rejection) {
          const build = await pioBuild(join(dir, "counterexample-pio"), scale.files);
          esp32_counterexample = { fault: scale.fault, platformio_compiles: build.ok, native_rejection: rejection.reason };
          if (!build.ok) process.exitCode = 1;
        } else process.exitCode = 1;
      }
      console.log(JSON.stringify({
        mpn: spec.mpn,
        scope: circuit ? "native gates on the generated circuit" : "driver-only native gate; no circuit supplied",
        baseline: {
          platformio: compiled, first_contact: contact?.pass ?? null,
          native: decision.proven, reason: decision.reason,
          circuit_failures: circuit ? checkCircuit(circuit, circuit_facts?.pins).filter(c => !c.pass).map(c => c.detail) : null,
        },
        ...result,
        timing: timingFacts(spec),
        datasheet_read: process.argv.includes("--check-revision") ? await datasheetRevision(spec) : undefined,
        esp32_counterexample,
      }));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
}

main().catch(error => { console.error((error as Error).message); process.exitCode = 1; });
