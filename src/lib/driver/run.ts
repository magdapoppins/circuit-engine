// Whole pipeline for one part: extract -> generate -> gate -> out/<mpn>/.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runStage } from "../run-stage";
import { extractSpec, type ExtractOptions, type Extraction } from "./extract";
import { decide, proveDriver, type Decision, type GateOutcome } from "./gate";
import { defaultLlm, finishReadme, llmBackend, type Generate, type LibraryFile } from "./generate";
import type { Spec } from "./spec";

export interface Evidence {
  mpn: string;
  proven: boolean;
  verdict: string;
  failed_step: Decision["failed_step"];
  reason: string;
  datasheet_url: string | null;
  datasheet_revision: string | null;
  urls: Extraction["candidates"];
  facts: { agreed: number; disputed: number };
  extraction_runs: Record<string, number>;
  worked_examples: number;
  examples_passed: number;
  compiled: boolean;
  repair_rounds: number;
  rounds: GateOutcome["rounds"];
  checks: { name: string; pass: boolean; detail: string }[];
  prompt_names_part: boolean;
  llm_command: string;
  generator?: GateOutcome["generator"];
  /** `extract` and `keenable` exist on a fresh run only: they are not written to evidence.json. */
  seconds: { total: number; extract?: number; llm: number; build: number; host: number };
  keenable?: { usd: number; calls: number; failed_calls: number };
  finished_at: string;
}

export interface DriverRun {
  proven: boolean;
  evidence: Evidence;
  spec: Spec | null;
  files: LibraryFile[];
  compile_log: string;
  out_dir: string;
}

export interface RunOptions extends ExtractOptions {
  outRoot?: string;
  generate?: Generate;
}

export const safeName = (mpn: string) => mpn.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60) || "part";

const round1 = (value: number) => Math.round(value * 10) / 10;

export async function runDriver(mpn: string, options: RunOptions = {}, read?: Extraction): Promise<DriverRun> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const outDir = resolve(options.outRoot ?? join(process.cwd(), "out"), safeName(mpn));
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(outDir, path)), { recursive: true });
    writeFileSync(join(outDir, path), content);
  };

  const extraction = read ?? await runStage("extract driver facts", 180_000, () => extractSpec(mpn, options), log);
  const spec = extraction.spec;
  write("extraction.json", JSON.stringify({ ...extraction, spec: undefined, facts: undefined, raw_runs: undefined }, null, 1));
  write("facts.json", JSON.stringify(extraction.facts, null, 1));
  write("raw-runs.json", JSON.stringify(extraction.raw_runs, null, 1));
  if (spec) write("spec.json", JSON.stringify(spec, null, 1));

  let gate: GateOutcome | null = null;
  let decision: Decision;
  if (spec) {
    log(`spec: ${spec.facts.agreed} facts agreed, ${spec.facts.disputed} disputed, ${spec.measurements.length} measurement(s), ${spec.worked_examples.length} worked example(s)`);
    gate = await runStage("driver generation and proof", 660_000, () => proveDriver(spec, options.generate ?? defaultLlm(), join(outDir, "work"), log), log);
    decision = gate.decision;
  } else {
    decision = decide({ spec: null, filesOk: false, build: null, host: null, date: "" });
    decision.reason = extraction.error ?? decision.reason;
  }

  const files = (gate?.files ?? []).map((f) => (f.path === "README.md" && spec ? { ...f, content: finishReadme(f.content, spec) } : f));
  for (const file of files) write(`library/${file.path}`, file.content);
  write("gate.log", `${gate?.log ?? decision.verdict}\n\n--- esp32 build ---\n${gate?.build?.log ?? ""}\n--- host test ---\n${gate?.host?.log ?? ""}\n`);

  const evidence: Evidence = {
    mpn,
    proven: decision.proven,
    verdict: decision.verdict,
    failed_step: decision.failed_step,
    reason: decision.reason,
    datasheet_url: spec?.datasheet_url ?? null,
    datasheet_revision: spec?.datasheet_revision ?? null,
    urls: extraction.candidates,
    facts: spec?.facts ?? { agreed: 0, disputed: 0 },
    extraction_runs: extraction.runs_per_pass,
    worked_examples: spec?.worked_examples.length ?? 0,
    examples_passed: gate?.host?.examples.filter((e) => e.pass).length ?? 0,
    compiled: gate?.build?.ok ?? false,
    repair_rounds: gate?.repair_rounds ?? 0,
    rounds: gate?.rounds ?? [],
    checks: gate?.host?.checks ?? [],
    prompt_names_part: gate?.prompt_names_part ?? false,
    llm_command: options.generate ? "injected" : llmBackend(),
    ...(gate?.generator ? { generator: gate.generator } : {}),
    seconds: {
      total: round1((Date.now() - started) / 1000 + (read?.seconds ?? 0)),
      extract: round1(extraction.seconds),
      llm: round1(gate?.seconds.llm ?? 0),
      build: round1(gate?.seconds.build ?? 0),
      host: round1(gate?.seconds.host ?? 0),
    },
    keenable: { usd: extraction.keenable_usd, calls: extraction.calls.length, failed_calls: extraction.calls.filter((c) => c.error).length },
    finished_at: new Date().toISOString(),
  };
  // The stored file leaves out what we measured about the data provider (cost, call counts, fetch seconds): those
  // stay in memory for the operator's log and are never published.
  const stored = { ...evidence, seconds: { ...evidence.seconds, extract: undefined }, keenable: undefined };
  write("evidence.json", JSON.stringify(stored, null, 1));
  return { proven: decision.proven, evidence, spec, files, compile_log: gate?.build?.log ?? "", out_dir: outDir };
}

export function summaryLine(e: Evidence): string {
  return `${e.mpn}: ${e.proven ? "PROVEN" : "NOT PROVEN"} | facts ${e.facts.agreed} agreed / ${e.facts.disputed} disputed | repair rounds ${e.repair_rounds} | compiled ${e.compiled ? "yes" : "no"} | examples ${e.examples_passed}/${e.worked_examples} | ${e.seconds.total} s | ${e.verdict}`;
}
