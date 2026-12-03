import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractSpec, type ExtractOptions } from "../driver/extract";
import { pioBuild, proveDriver } from "../driver/gate";
import { commandLlm, finishReadme, parseFiles, REQUIRED_FILES, type Generate, type LibraryFile } from "../driver/generate";
import { safeName, type Evidence as DriverEvidence } from "../driver/run";
import type { Spec } from "../driver/spec";
import { extractCircuitFacts, type CircuitFacts } from "../kit/facts";
import { runKit, type KitRun } from "../kit/kit";
import { assertPartNumber, ComparisonError, memoryPrompt } from "./memory";

interface SharedInputs {
  spec: Spec;
  circuit_facts: CircuitFacts;
}

// runKit's existing on-disk input boundary. This adapter seeds it, never computes a gate verdict.
interface KitBase extends SharedInputs {
  mpn: string;
  files: LibraryFile[];
  driver_evidence: Pick<DriverEvidence, "compiled" | "reason">;
  driver_dir: string;
  circuit_error: null;
  seconds: { driver: number; circuit_facts: number };
  keenable_usd: { driver: number; circuit: number };
  ato_cache: null;
}

interface Options extends Pick<ExtractOptions, "datasheetUrl" | "manufacturer"> {
  kitDir?: string;
  outRoot?: string;
  /** Test seam; the CLI always uses the same configured command for both arms. */
  generate?: Generate;
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const elapsed = (started: number) => (performance.now() - started) / 1000;
const writeJson = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });

function checkSpec(spec: Spec | null | undefined, mpn: string): asserts spec is Spec {
  if (!spec || spec.mpn !== mpn || !spec.datasheet_url || !Array.isArray(spec.measurements) || !Array.isArray(spec.i2c_addresses)) {
    throw new ComparisonError("Expected a datasheet spec for the named part.");
  }
  if (!Array.isArray(spec.worked_examples) || !spec.worked_examples.length) {
    throw new ComparisonError("The shared spec has no worked examples; this comparison requires at least one.");
  }
}

async function getInputs(mpn: string, options: Options) {
  const started = performance.now();
  let input: SharedInputs;
  let keenableUsd = 0;
  if (options.kitDir) {
    let fixture: Partial<SharedInputs>;
    try {
      fixture = JSON.parse(readFileSync(join(options.kitDir, "base.json"), "utf8"));
      if (!fixture || typeof fixture !== "object") throw new Error();
    } catch {
      throw new ComparisonError("Could not read the kit fixture's base.json.");
    }
    const { spec, circuit_facts } = fixture;
    checkSpec(spec, mpn);
    if (!circuit_facts) throw new ComparisonError("The kit base fixture lacks circuit facts.");
    input = { spec, circuit_facts }; // do not reuse its driver, compile status or atopile cache
  } else {
    const driver = await extractSpec(mpn, { datasheetUrl: options.datasheetUrl, manufacturer: options.manufacturer });
    checkSpec(driver.spec, mpn);
    const circuit = await extractCircuitFacts(mpn, driver.spec.datasheet_url);
    if (!circuit.facts) throw new ComparisonError("Circuit facts could not be extracted.");
    input = { spec: driver.spec, circuit_facts: circuit.facts };
    keenableUsd = Number((driver.keenable_usd + circuit.keenable_usd).toFixed(4));
  }
  if (input.circuit_facts.mpn !== mpn || input.circuit_facts.source_url !== input.spec.datasheet_url) {
    throw new ComparisonError("The spec and circuit facts must name the same part and datasheet.");
  }
  // Capture before generation. Each consumer gets its own deserialization of these same bytes.
  return { snapshot: JSON.stringify(input), seconds: elapsed(started), keenableUsd };
}

async function generateMemory(mpn: string, generate: Generate, dir: string) {
  const started = performance.now();
  let output: string;
  try {
    output = await generate(memoryPrompt(mpn));
  } catch {
    return { files: [], compiled: false, reason: "the memory generator command failed", llmSeconds: elapsed(started), buildSeconds: null };
  }
  const llmSeconds = elapsed(started);
  const parsed = parseFiles(output);
  const files = REQUIRED_FILES.flatMap((path) => parsed.find((file) => file.path === path) ?? []);
  if (files.length !== REQUIRED_FILES.length) {
    const missing = REQUIRED_FILES.filter((path) => !files.some((file) => file.path === path));
    return { files: [], compiled: false, reason: `the memory generator omitted required files: ${missing.join(", ")}`, llmSeconds, buildSeconds: null };
  }
  const build = await pioBuild(join(dir, "work", "pio"), files);
  return { files, compiled: build.ok, reason: "", llmSeconds, buildSeconds: build.seconds };
}

async function grade(mpn: string, outRoot: string, snapshot: string, files: LibraryFile[], compiled: boolean, reason: string, seconds: number) {
  const kitDir = join(outRoot, safeName(mpn));
  mkdirSync(kitDir, { recursive: true });
  const base: KitBase = {
    ...JSON.parse(snapshot) as SharedInputs, mpn, files, driver_evidence: { compiled, reason },
    driver_dir: outRoot, circuit_error: null, seconds: { driver: seconds, circuit_facts: 0 },
    keenable_usd: { driver: 0, circuit: 0 }, ato_cache: null,
  };
  writeJson(join(kitDir, "base.json"), base);
  // The actual production kit gate runs without a mutation. fresh would ignore the snapshot and re-extract.
  return runKit(mpn, { outRoot });
}

function summarize(run: KitRun) {
  const { verdict, failed, out_dir, simulated, address, seconds } = run.evidence;
  return { proven: run.proven, verdict, failed, address, simulated, gateSeconds: seconds.gates, outDir: out_dir, ...run.gate };
}

export async function compareDrivers(mpn: string, options: Options = {}) {
  assertPartNumber(mpn);
  const command = process.env.DRIVER_LLM_CMD;
  if (!options.generate && !command?.trim()) throw new ComparisonError("Set DRIVER_LLM_CMD explicitly; the comparison does not use a fallback model.");
  const invoke = options.generate ?? commandLlm(command);
  const generate: Generate = async (prompt) => {
    try {
      return await invoke(prompt);
    } catch {
      // proveDriver records exceptions; the production command's error can include provider output.
      throw new ComparisonError("driver generator invocation failed");
    }
  };
  const started = performance.now();
  const { snapshot, seconds: inputSeconds, keenableUsd } = await getInputs(mpn, options);
  const { spec } = JSON.parse(snapshot) as SharedInputs;
  const outRoot = resolve(options.outRoot ?? join("out", "twodrivers"));
  mkdirSync(outRoot, { recursive: true });
  const outDir = mkdtempSync(join(outRoot, `${safeName(mpn)}-`));
  const aDir = join(outDir, "A-memory");
  const bDir = join(outDir, "B-datasheet");
  writeJson(join(outDir, "inputs.json"), JSON.parse(snapshot));

  const aStarted = performance.now();
  const a = await generateMemory(mpn, generate, aDir);
  const aGenerationSeconds = elapsed(aStarted);
  const aRun = await grade(mpn, aDir, snapshot, a.files, a.compiled, a.reason, aGenerationSeconds);
  const aSeconds = elapsed(aStarted);

  const bStarted = performance.now();
  const b = await proveDriver(spec, generate, join(bDir, "work"));
  const bFiles = b.files.map((file) => file.path === "README.md" ? { ...file, content: finishReadme(file.content, spec) } : file);
  const bGenerationSeconds = elapsed(bStarted);
  const bRun = await grade(mpn, bDir, snapshot, bFiles, b.build?.ok === true, b.decision.reason, bGenerationSeconds);
  const bSeconds = elapsed(bStarted);

  const circuit = JSON.stringify(aRun.circuit);
  if (!aRun.circuit || circuit !== JSON.stringify(bRun.circuit) || aRun.ato !== bRun.ato ||
      [aRun, bRun].some((run) => JSON.stringify({ spec: run.facts.driver, circuit_facts: run.facts.circuit }) !== snapshot)) {
    throw new ComparisonError("The production kit runs did not use identical circuit and datasheet inputs.");
  }
  const report = {
    mpn, outDir,
    shared: {
      source: options.kitDir ? "kit-base-fixture" : "extracted-once", datasheetUrl: spec.datasheet_url,
      snapshotSha256: digest(snapshot), circuitSha256: digest(circuit), workedExamples: spec.worked_examples.length,
      inputSeconds, keenableUsd, generator: options.generate ? "injected" : "DRIVER_LLM_CMD (same command; model not observable)",
    },
    A: {
      ...summarize(aRun), seconds: aSeconds,
      generation: { calls: 1, promptNamesPart: true, seconds: aGenerationSeconds, llmSeconds: a.llmSeconds, buildSeconds: a.buildSeconds },
    },
    B: {
      ...summarize(bRun), seconds: bSeconds,
      generation: {
        calls: b.rounds.length, promptNamesPart: b.prompt_names_part, repairRounds: b.repair_rounds, seconds: bGenerationSeconds,
        llmSeconds: b.seconds.llm, buildSeconds: b.seconds.build, preflightHostSeconds: b.seconds.host,
        rounds: b.rounds.map(({ feedback, error, ...round }) => ({ ...round, hadFeedback: Boolean(feedback), invocationFailed: Boolean(error) })),
      },
    },
    seconds: elapsed(started),
  };
  writeJson(join(outDir, "comparison.json"), report);
  return report;
}
