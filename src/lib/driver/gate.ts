// The gate: (a) PlatformIO build for esp32dev, (b) host test of the same source against the device model,
// (c) at most three repair rounds fed with the compiler and test output. It decides proven / not proven.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { GeneratorReceipt } from "../kit/provenance";
import { parallelStages, runStage, stageSignal, StageTimeout } from "../run-stage";
import { runTool } from "../run-tool";
import { buildPrompt, leaksPartName, parseFiles, REQUIRED_FILES, type Generate, type LibraryFile } from "./generate";
import { ModelRequestError, ModelTimeoutError } from "./model-retry";
import { deviceId, deviceTiming, hostTestFiles } from "./model";
import { buildEsp32, ESP32_INI } from "./pio-cache";
import type { Spec } from "./spec";
import { oracleFailureDetail } from "./oracle-feedback";

export const MAX_REPAIR_ROUNDS = 3;
export const MIN_EXAMPLES = 2;

export interface ExampleResult {
  index: number;
  measurement: string;
  raw: string;
  began: boolean;
  read_ok: boolean;
  value: number | null;
  expected: number;
  tolerance: number;
  pass: boolean;
}

export interface CheckResult {
  name: string;
  pass: boolean;
  detail: string;
}

export interface HostResult {
  built: boolean;
  completed: boolean;
  examples: ExampleResult[];
  checks: CheckResult[];
  log: string;
  seconds: number;
}

export interface BuildResult {
  ok: boolean;
  log: string;
  seconds: number;
}

export type FailedStep = "extract" | "generate" | "compile" | "host_build" | "host_test" | "examples" | null;

export interface Decision {
  proven: boolean;
  failed_step: FailedStep;
  reason: string;
  verdict: string;
}

function writeAll(dir: string, files: { path: string; content: string }[]) {
  for (const file of files) {
    const target = join(dir, file.path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, file.content);
  }
}

const pick = (files: LibraryFile[], path: string) => files.find((f) => f.path === path)?.content ?? "";

/** (a) The library and its example sketch must build for esp32dev. */
export async function pioBuild(dir: string, files: LibraryFile[]): Promise<BuildResult> {
  const ran = await buildEsp32(dir, [
    { path: "platformio.ini", content: ESP32_INI },
    { path: "src/main.cpp", content: `#include <Arduino.h>\n${pick(files, "examples/Basic/Basic.ino")}` },
    { path: "lib/DeviceX/DeviceX.h", content: pick(files, "DeviceX.h") },
    { path: "lib/DeviceX/DeviceX.cpp", content: pick(files, "DeviceX.cpp") },
  ]);
  return { ok: ran.code === 0, log: ran.output, seconds: ran.seconds };
}

/** (b) The same driver source against the device model generated from the spec. */
export async function hostTest(dir: string, spec: Spec, files: LibraryFile[]): Promise<HostResult> {
  rmSync(dir, { recursive: true, force: true });
  const plan = hostTestFiles(spec);
  writeAll(dir, [...plan.files, { path: "DeviceX.h", content: pick(files, "DeviceX.h") }, { path: "DeviceX.cpp", content: pick(files, "DeviceX.cpp") }]);
  const compile = await runTool(
    "compile host", process.env.HOST_CXX || "g++",
    ["-std=c++17", "-O1", "-w", "-fmax-errors=15", "-I", dir, join(dir, "DeviceX.cpp"), join(dir, "test_main.cpp"), "-o", join(dir, "host_test")],
    { timeoutMs: 120_000 },
  );
  if (compile.code !== 0) return { built: false, completed: false, examples: [], checks: [], log: compile.output, seconds: compile.seconds };
  const test = await runTool("run native examples", join(dir, "host_test"), [], { cwd: dir, timeoutMs: 15_000 });
  const examples: ExampleResult[] = [];
  const checks: CheckResult[] = [];
  for (const line of test.output.split("\n")) {
    if (!line.startsWith("RESULT ")) continue;
    try {
      const parsed = JSON.parse(line.slice(7)) as { kind: string } & Record<string, unknown>;
      if (parsed.kind === "example") examples.push(parsed as unknown as ExampleResult);
      else checks.push(parsed as unknown as CheckResult);
    } catch {
      // an unparsable line stays in the log and the run counts as incomplete
    }
  }
  const completed = test.code === 0 && test.output.includes("\nDONE") && examples.length === plan.examples.length && checks.length === plan.checks.length;
  return { built: true, completed, examples, checks, log: test.output, seconds: compile.seconds + test.seconds };
}

const distinct = (examples: ExampleResult[]) => new Set(examples.map((e) => `${e.measurement}|${e.raw}`)).size;

/** The whole verdict rule in one place. */
export function decide(input: { spec: Spec | null; filesOk: boolean; build: BuildResult | null; host: HostResult | null; date: string }): Decision {
  const not = (failed_step: FailedStep, reason: string): Decision => ({ proven: false, failed_step, reason, verdict: `not proven: ${reason}` });
  const { spec, build, host } = input;
  if (!spec) return not("extract", "no datasheet could be read");
  if (!input.filesOk || !build || !host) return not("generate", "the generator did not return the four library files");
  if (!build.ok) return not("compile", "the driver does not compile for esp32dev");
  if (!host.built) return not("host_build", "the driver does not compile against the fake bus (it uses something outside the allowed Arduino/Wire subset)");
  if (!host.completed) return not("host_test", "the host test did not run to the end (crash, hang or missing result)");
  const failedCheck = host.checks.find((c) => !c.pass);
  if (failedCheck) return not("host_test", `check ${failedCheck.name} failed: ${oracleFailureDetail(failedCheck.name, failedCheck.detail, spec)}`);
  const failed = host.examples.filter((e) => !e.pass);
  if (failed.length) {
    const e = failed[0];
    return not("host_test", `${failed.length} of ${host.examples.length} datasheet examples decoded wrongly (${e.measurement} raw ${e.raw}: got ${e.value ?? "no value"}, datasheet says ${e.expected})`);
  }
  const count = distinct(host.examples);
  // One printed CRC vector is evidence only alongside the corrupt-frame check and
  // independent numerical coverage of *every* agreed measurement formula.
  const crcExample = host.checks.some(c => c.name === "crc_worked_example" && c.pass)
    && host.checks.some(c => c.name === "crc_corrupt" && c.pass)
    && spec.measurements.length > 0
    && spec.measurements.every((_, i) => host.checks.some(c => c.name === `oracle_${i}` && c.pass));
  if (crcExample && count < MIN_EXAMPLES) return {
    proven: true, failed_step: null,
    reason: `the datasheet's printed CRC example passed; corrupt frames were rejected and all agreed measurement formulas passed independent raw-word tests`,
    verdict: `proven against datasheet ${spec.datasheet_url} in simulation, ${input.date}`,
  };
  if (count < MIN_EXAMPLES) return not("examples", `only ${count} worked example(s) agreed from the datasheet; ${MIN_EXAMPLES} are needed (compiled draft, math unproven)`);
  if (!host.examples.some((e) => e.expected !== 0)) return not("examples", "every agreed worked example has the value 0, which a broken driver also returns");
  return {
    proven: true,
    failed_step: null,
    reason: `${count} datasheet examples decoded correctly through the simulated bus`,
    verdict: `proven against datasheet ${spec.datasheet_url} in simulation, ${input.date}`,
  };
}

/** What the model is shown after a failed round: errors and failing cases, not megabytes of build log. */
export function feedbackFor(build: BuildResult, host: HostResult, spec?: Spec): string {
  const parts: string[] = [];
  if (!build.ok) {
    const lines = build.log.split("\n");
    const errors = lines.filter((l) => /error|undefined reference|\^|^\s+\d+ \|/i.test(l)).slice(0, 60);
    parts.push(`ESP32 build (pio run, board esp32dev) FAILED:\n${(errors.length ? errors : lines.slice(-40)).join("\n")}`);
  }
  if (!host.built) parts.push(`Host build against the fake Arduino/Wire FAILED (only the allowed Wire methods exist there):\n${host.log.split("\n").slice(0, 60).join("\n")}`);
  else {
    if (!host.completed) parts.push(`Host test did not finish (crash, endless loop or too many bus transactions). Output tail:\n${host.log.split("\n").slice(-15).join("\n")}`);
    for (const check of host.checks.filter((c) => !c.pass)) {
      parts.push(`Check ${check.name} FAILED: ${oracleFailureDetail(check.name, check.detail, spec)}`);
    }
    const failed = host.examples.filter((e) => !e.pass);
    if (failed.length) {
      parts.push(
        `${failed.length} of ${host.examples.length} datasheet examples FAILED on the simulated device:\n` +
          failed.slice(0, 6).map((e) => `- read_${e.measurement} with raw word ${e.raw} on the bus: begin()=${e.began}, read returned ${e.read_ok}, value ${e.value}, datasheet value ${e.expected} (tolerance ${e.tolerance})`).join("\n"),
      );
      const first = failed[0].index;
      const notes = host.log.split("\n").filter((l) => l.startsWith(`NOTE example ${first} `)).slice(0, 40);
      if (notes.length) parts.push(`Device model notes and bus trace of the first failing example:\n${notes.join("\n")}`);
    }
  }
  return parts.join("\n\n");
}

export interface Round {
  round: number;
  llm_seconds: number;
  files_ok: boolean;
  compiled: boolean;
  host_built: boolean;
  examples_passed: number;
  examples_total: number;
  checks_failed: string[];
  feedback: string | null;
  error?: string;
}

export interface GateOutcome {
  decision: Decision;
  files: LibraryFile[];
  generator?: GeneratorReceipt;
  rounds: Round[];
  repair_rounds: number;
  build: BuildResult | null;
  host: HostResult | null;
  prompt_names_part: boolean;
  seconds: { llm: number; build: number; host: number };
  log: string;
}

/** Generate, check, repair. Stops at the first round where nothing fails, or after MAX_REPAIR_ROUNDS repairs. */
export async function proveDriver(spec: Spec, generate: Generate, workDir: string, log: (line: string) => void = () => {}): Promise<GateOutcome> {
  const date = new Date().toISOString().slice(0, 10);
  const rounds: Round[] = [];
  const seconds = { llm: 0, build: 0, host: 0 };
  const logLines: string[] = [];
  let files: LibraryFile[] = [];
  let build: BuildResult | null = null;
  let host: HostResult | null = null;
  let filesOk = false;
  let feedback: string | null = null;
  let promptNamesPart = false;
  // Keep the best complete attempt: a repair that makes things worse must not replace it.
  let best: { files: LibraryFile[]; build: BuildResult; host: HostResult; score: number; generator?: GeneratorReceipt } | null = null;

  for (let round = 0; round <= MAX_REPAIR_ROUNDS; round++) {
    const timing = deviceTiming(spec);
    const id = deviceId(spec);
    const requirements = [
      id ? `begin() must read ${id.width_bits} bits from ID register 0x${id.address.toString(16)} and accept the datasheet's ID 0x${id.reset_value!.toString(16)}, rejecting a different device.` : "",
      timing?.power_up.maximum_ms != null ? `Do not assume the sensor is usable before the specified power-up bound of ${timing.power_up.maximum_ms} ms.` : "",
      timing?.conversion.maximum_ms != null ? `A single conversion takes up to ${timing.conversion.maximum_ms} ms. Use each command's documented maximum where applicable, not the typical time.` : "",
      timing?.configuration?.averages ? `Prefer waiting for the conversion-ready bit in register 0x01 (bit 13). The reset averaging mode takes eight conversions, not one; if using a fixed wait, allow at least ${timing.conversion.maximum_ms! * 8} ms after ADC start.` : "",
      timing?.commands ? `Audited command maximums in milliseconds (decimal command: ms): ${JSON.stringify(Object.fromEntries(Object.entries(timing.commands).map(([code, t]) => [code, t.maximum_ms])))}.` : "",
    ].filter(Boolean);
    const prompt = buildPrompt(spec, feedback && files.length ? { files, feedback } : undefined) + (requirements.length ? `\n\nAdditional datasheet constraints:\n${requirements.join("\n")}` : "");
    promptNamesPart ||= leaksPartName(prompt, spec.mpn);
    writeAll(workDir, [{ path: `prompts/round-${round}.txt`, content: prompt }]);
    const entry: Round = { round, llm_seconds: 0, files_ok: false, compiled: false, host_built: false, examples_passed: 0, examples_total: spec.worked_examples.length, checks_failed: [], feedback: null };
    rounds.push(entry);
    const started = Date.now();
    let output = "";
    let generator: GeneratorReceipt | undefined;
    try {
      output = await runStage("generate driver", 430_000, () => generate(prompt, (receipt) => { generator = receipt; }), log);
    } catch (error) {
      stageSignal()?.throwIfAborted();
      if (error instanceof StageTimeout) throw error;
      if (error instanceof ModelTimeoutError) throw new StageTimeout("generate driver");
      entry.error = String(error).slice(0, 300);
      // A failed provider request is not a code repair. The backend already handled transient retries.
      if (error instanceof ModelRequestError) {
        entry.llm_seconds = (Date.now() - started) / 1000;
        seconds.llm += entry.llm_seconds;
        log(`round ${round}: generator did not return a response (${entry.error})`);
        break;
      }
    }
    entry.llm_seconds = (Date.now() - started) / 1000;
    seconds.llm += entry.llm_seconds;
    const parsed = parseFiles(output);
    const missing = REQUIRED_FILES.filter((path) => !parsed.some((f) => f.path === path));
    if (missing.length) {
      feedback = `Your answer did not contain these files in the required "=== FILE: path ===" format: ${missing.join(", ")}`;
      entry.feedback = feedback;
      logLines.push(`round ${round}: generator output unusable (${entry.error ?? `missing ${missing.join(", ")}`})`);
      log(logLines.at(-1)!);
      if (!files.length) files = parsed;
      continue;
    }
    files = parsed;
    filesOk = true;
    entry.files_ok = true;
    [build, host] = await parallelStages(
      () => pioBuild(join(workDir, "pio"), files),
      () => hostTest(join(workDir, "host"), spec, files),
    );
    seconds.build += build.seconds;
    seconds.host += host.seconds;
    entry.compiled = build.ok;
    entry.host_built = host.built;
    entry.examples_passed = host.examples.filter((e) => e.pass).length;
    entry.examples_total = host.examples.length;
    entry.checks_failed = host.checks.filter((c) => !c.pass).map((c) => c.name);
    writeAll(workDir, [
      { path: `rounds/${round}/pio.log`, content: build.log },
      { path: `rounds/${round}/host.log`, content: host.log },
      ...files.map((f) => ({ path: `rounds/${round}/${f.path}`, content: f.content })),
    ]);
    const clean = build.ok && host.built && host.completed && !entry.checks_failed.length && entry.examples_passed === host.examples.length;
    const score = (build.ok ? 1000 : 0) + (host.built ? 500 : 0) + (host.completed ? 100 : 0) - 50 * entry.checks_failed.length + entry.examples_passed;
    if (!best || score > best.score) best = { files, build, host, score, generator };
    logLines.push(
      `round ${round}: llm ${entry.llm_seconds.toFixed(0)} s, esp32 build ${build.ok ? "ok" : "FAILED"} (${build.seconds.toFixed(0)} s), host ${host.built ? (host.completed ? "ran" : "did not finish") : "build FAILED"}, examples ${entry.examples_passed}/${host.examples.length}${entry.checks_failed.length ? `, checks failed: ${entry.checks_failed.join(", ")}` : ""}`,
    );
    log(logLines.at(-1)!);
    if (clean) break;
    feedback = feedbackFor(build, host, spec);
    entry.feedback = feedback;
  }

  if (best) ({ files, build, host } = best);
  const decision = decide({ spec, filesOk, build, host, date });
  const requestError = rounds.at(-1)?.error;
  if (!filesOk && requestError) {
    decision.reason = `driver generation did not return a response: ${requestError}`;
    decision.verdict = `not proven: ${decision.reason}`;
  }
  logLines.push(decision.verdict);
  return {
    decision, files: filesOk ? files : [], rounds, repair_rounds: Math.max(0, rounds.length - 1), build, host,
    ...(best?.generator ? { generator: best.generator } : {}),
    prompt_names_part: promptNamesPart, seconds, log: logLines.join("\n"),
  };
}
