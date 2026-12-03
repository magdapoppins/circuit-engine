#!/usr/bin/env tsx
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PASSES as DRIVER_PASSES, type Extraction } from "../src/lib/driver/extract";
import { hostTest } from "../src/lib/driver/gate";
import { REQUIRED_FILES } from "../src/lib/driver/generate";
import { agree, buildSpec, hex, type Agreement, type Spec } from "../src/lib/driver/spec";
import { busFromCircuit, firmwareUse, specOnBus } from "../src/lib/kit/bus";
import { checkCircuit } from "../src/lib/kit/checks";
import { buildCircuit } from "../src/lib/kit/circuit";
import { judgeExamples } from "../src/lib/kit/examplesGate";
import { buildFacts, normPin, PASSES as CIRCUIT_PASSES, type CircuitFacts } from "../src/lib/kit/facts";
import { fixedAddressFromText } from "../src/lib/kit/fixedaddr";
import { firstContact } from "../src/lib/kit/gates";
import { documentIsAbout, normaliseMpn } from "../src/lib/kit/kit";
import { discoverAttempts, readInputs, type Attempt, type ReplayInputs } from "./replay-inputs";

export const FAILURE_CLASSES = ["no_examples_attached", "no_measurement", "address_unresolved", "no_source_text", "wrong_source_selected", "pin_mapping", "ack_no_data", "decode_mismatch", "circuit_sanity", "compile", "timeout", "other"] as const;
type FailureClass = typeof FAILURE_CLASSES[number];
type Stage = "recorded" | "inputs" | "normalisation" | "circuit" | "host_compile" | "first_contact" | "examples" | "gate";
type Verdict = "host_pass" | "not_proven" | "cannot_judge";

export interface ReplayRow {
  id: string;
  part: string;
  stage: Stage;
  verdict: Verdict;
  failure_class: FailureClass | null;
  reason: string;
  inputs: { driver: "raw" | "snapshot" | "missing"; circuit: "raw" | "snapshot" | "missing"; firmware: boolean; source_text: boolean };
}

type RawRuns = Extraction["raw_runs"];
const DATE_UNKNOWN = "1970-01-01";
const clean = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 360);
const timedOut = (text: string) => /killed after|timed?\s*out|timeout|waits forever|ETIMEDOUT/i.test(text);

function normalisePasses(passes: typeof DRIVER_PASSES | typeof CIRCUIT_PASSES, raw: RawRuns) {
  return passes.map((pass) => {
    // Requests can finish out of order. Match extractSpec's vote order and never count one run twice.
    const runs = new Map<number, Record<string, unknown>>();
    for (const { pass: name, run, structured } of raw) {
      if (name === pass.name && Number.isInteger(run) && run >= 0 && structured && typeof structured === "object" && !Array.isArray(structured) && !runs.has(run)) {
        runs.set(run, structured as Record<string, unknown>);
      }
    }
    return [...runs].sort(([a], [b]) => a - b).map(([, reading]) => pass.facts(reading));
  });
}

const combineDriver = (raw: RawRuns): Agreement => {
  const combined: Agreement = { agreed: new Map(), disputed: [] };
  for (const runs of normalisePasses(DRIVER_PASSES, raw)) {
    const { agreed, disputed } = agree(runs);
    for (const [k, v] of agreed) combined.agreed.set(k, v);
    combined.disputed.push(...disputed);
  }
  return combined;
};

// The circuit readings do not include external figure observations or the text-only fixed-address fallback.
// Preserve only explicit recorded evidence for those steps; never promote an address from the driver spec.
function circuitWithSupplements(facts: CircuitFacts, saved: CircuitFacts | null, spec: Spec, pages: string[] | null): CircuitFacts {
  if (saved?.figure && saved.source_url === facts.source_url) {
    const caps = new Set(facts.decoupling.map((cap) => normPin(cap.pin)));
    facts = {
      ...facts,
      decoupling: [...facts.decoupling, ...saved.decoupling.filter((cap) => cap.source && !caps.has(normPin(cap.pin)) && facts.pins.some((pin) => normPin(pin.name) === normPin(cap.pin)))],
      ...(facts.pullup_ohm === null && facts.pullups_required !== false && saved.pullup_source && saved.pullup_ohm !== null ? { pullup_ohm: saved.pullup_ohm, pullup_source: saved.pullup_source } : {}),
    };
  }
  // A stored fixed-address row is a previous fallback result, not a row voted from the address table.
  const table = facts.address_table.filter((row) => !row.source?.startsWith("datasheet text, page "));
  if (table.length || facts.pins.some((pin) => pin.role === "address")) return facts;
  facts = { ...facts, address_table: table };
  const fallback = pages?.some((page) => page.trim()) ? fixedAddressFromText(pages) : null;
  const storedRow = saved?.source_url === facts.source_url && saved.address_table.length === 1 && saved.address_table[0].source?.startsWith("datasheet text, page ")
    ? saved.address_table[0] : null;
  const row = fallback && "found" in fallback
    ? { address: fallback.found.address, straps: {}, variant: null, source: fallback.found.source }
    : fallback ? null : storedRow;
  if (row && (!spec.i2c_addresses.length || spec.i2c_addresses.includes(row.address))) return { ...facts, address_table: [row] };
  const reason = row
    ? `the text states ${hex(row.address)} but the driver readings agreed on ${spec.i2c_addresses.map((a) => hex(a)).join(", ")}; none chosen`
    : fallback && "cannot_judge" in fallback ? fallback.cannot_judge
      : saved?.address_cannot_judge ?? "no agreed address table, and no stored datasheet text or fixed-address evidence; not guessed";
  return { ...facts, address_cannot_judge: reason };
}

export function classifyRecorded(reason: string): FailureClass {
  if (timedOut(reason)) return "timeout";
  if (/no (?:reproducible )?worked|(?:only |\b)0 worked example|no attached examples/i.test(reason)) return "no_examples_attached";
  if (/no (?:agreed )?measurements?|no conversion/i.test(reason)) return "no_measurement";
  if (/cannot judge.*address|no (?:agreed )?address|address is undefined/i.test(reason)) return "address_unresolved";
  if (/pin mapping|swapped|gpio|does not reach.*pin/i.test(reason)) return "pin_mapping";
  if (/acknowledged.*(?:never got|no) data/i.test(reason)) return "ack_no_data";
  if (/decoded wrongly|decode mismatch|formula check failed|contradicts the conversion/i.test(reason)) return "decode_mismatch";
  if (/circuit check failed|circuit sanity/i.test(reason)) return "circuit_sanity";
  if (/does not compile|failed to compile|does not build|compile failed/i.test(reason)) return "compile";
  return "other";
}

function replaySpec(mpn: string, input: ReplayInputs): { spec: Spec | null; agreedExamples: number | null } {
  const raw = input.rawDriver;
  const url = input.extractionSource ?? input.savedSpec?.datasheet_url;
  if (!raw?.length || !url) return { spec: input.savedSpec ?? null, agreedExamples: null };
  const agreement = combineDriver(raw);
  // buildSpec removes agreed examples that cannot be attached. Count them before it mutates the agreement.
  const agreedExamples = [...agreement.agreed.keys()].filter((k) => k.startsWith("ex:")).length;
  return { spec: buildSpec({ mpn, datasheet_url: url, fetched_at: input.savedSpec?.fetched_at ?? DATE_UNKNOWN }, agreement), agreedExamples };
}

export async function replayAttempt(attempt: Attempt, scratch: string): Promise<ReplayRow> {
  const part = normaliseMpn(attempt.mpn);
  const inputs: ReplayRow["inputs"] = { driver: "missing", circuit: "missing", firmware: false, source_text: false };
  const result = (stage: Stage, verdict: Verdict, failure_class: FailureClass | null, reason: string): ReplayRow =>
    ({ id: attempt.id, part, stage, verdict, failure_class, reason: clean(reason), inputs });
  const cannot = (stage: Stage, reason: string, classification: FailureClass = "other") => result(stage, "cannot_judge", classification, reason);
  const fail = (stage: Stage, classification: FailureClass, reason: string) => result(stage, "not_proven", classification, reason);
  let stage: Stage = "inputs";
  try {
    const input = readInputs(attempt);
    inputs.source_text = input.pageTexts?.some((page) => page.trim().length > 0) ?? false;
    inputs.firmware = REQUIRED_FILES.filter((name) => name !== "README.md").every((name) => input.files.some((f) => f.path === name && f.content.trim()));
    stage = "normalisation";
    const { spec, agreedExamples } = replaySpec(part, input);
    if (!spec) {
      const recorded = attempt.recordedReason;
      return cannot(recorded ? "recorded" : "inputs", recorded ? `No replayable readings; recorded: ${recorded}` : "No stored driver readings or spec", recorded ? classifyRecorded(recorded) : "other");
    }
    inputs.driver = agreedExamples !== null ? "raw" : "snapshot";
    if (input.document && !documentIsAbout(part, input.document)) return fail(stage, "wrong_source_selected", "The recorded document identity does not name this part");
    const missingMeasurement = agreedExamples && !spec.worked_examples.length
      ? `No measurement/conversion agreed; ${agreedExamples} agreed numeric examples could not attach`
      : "No measurement/conversion agreed from the stored readings";
    stage = "circuit";
    const saved = input.savedCircuitFacts ?? null;
    let facts = saved;
    if (input.rawCircuit?.length) {
      facts = buildFacts({ mpn: part, source_url: saved?.source_url ?? spec.datasheet_url, fetched_at: saved?.fetched_at ?? spec.fetched_at }, normalisePasses(CIRCUIT_PASSES, input.rawCircuit));
      inputs.circuit = "raw";
    } else if (facts) inputs.circuit = "snapshot";
    if (!facts) {
      if (!spec.measurements.length) return cannot("normalisation", `${missingMeasurement}; circuit readings also unavailable`, "no_measurement");
      return cannot(stage, "No stored circuit readings; cannot configure the simulated bus");
    }
    facts = circuitWithSupplements(facts, saved, spec, input.pageTexts ?? null);
    const circuit = buildCircuit(spec, facts);
    const checks = checkCircuit(circuit).filter((check) => !check.pass);
    if (!inputs.firmware) {
      if (!spec.measurements.length) return cannot("normalisation", `${missingMeasurement}; stored firmware is incomplete`, "no_measurement");
      return cannot("inputs", "Stored driver or example sketch is missing; the native gates cannot run");
    }
    const bus = busFromCircuit(circuit, spec, firmwareUse(input.files));

    // Run sequentially within each attempt. At -j2 there are at most two compiler/test subprocesses active.
    stage = "host_compile";
    const contact = await firstContact(join(scratch, "contact"), spec, input.files, bus);
    const host = await hostTest(join(scratch, "examples"), specOnBus(spec, bus), input.files);
    if (!contact.built || !host.built) {
      const timeout = (!contact.built && timedOut(contact.log)) || (!host.built && timedOut(host.log));
      return fail(stage, timeout ? "timeout" : "compile", !contact.built ? contact.reason : "The driver does not build against the native sensor model");
    }
    stage = "examples";
    const examples = await judgeExamples(spec, input.files, bus, host, contact.pass, spec.fetched_at.slice(0, 10));
    if (!contact.pass) {
      const fault = bus.faults[0]?.code;
      if (fault === "strap" && !inputs.source_text && facts.address_cannot_judge && !facts.address_table.length && !facts.pins.some((pin) => pin.role === "address")) {
        return cannot("first_contact", `No attempt-bound page text to rerun the fixed-address fallback; ${contact.reason}`, "no_source_text");
      }
      const reasonClass: FailureClass = timedOut(`${contact.ended} ${contact.log}`) ? "timeout"
        : fault === "strap" ? "address_unresolved"
          : fault === "swapped" || fault === "not-wired" || fault === "firmware-pins" ? "pin_mapping"
            : fault ? "circuit_sanity"
              : !spec.measurements.length ? "no_measurement"
                : !spec.worked_examples.length && contact.model_notes.some((note) => /no raw measurement vector is attached/i.test(note)) ? "no_examples_attached"
                  : contact.transactions.some((t) => t.ack) ? "ack_no_data"
                    : bus.address !== null && contact.tried.length > 0 && !contact.tried.includes(bus.address) ? "address_unresolved" : "other";
      const missingPins = reasonClass === "pin_mapping" && ["i2c_sda", "i2c_scl"].some((role) => !facts.pins.some((pin) => pin.role === role));
      const reason = missingPins ? `No agreed SDA/SCL pin mapping; ${contact.reason}` : reasonClass === "no_measurement" ? `${missingMeasurement}; ${contact.reason}` : contact.reason;
      return fail("first_contact", reasonClass, reason);
    }
    if (checks.length) return fail("circuit", "circuit_sanity", `${checks[0].name}: ${checks[0].detail}`);
    if (!examples.pass) {
      if (timedOut(host.log) || timedOut(examples.reason)) return fail(stage, "timeout", examples.reason);
      if (host.completed && !host.checks.some((c) => !c.pass) && !spec.worked_examples.length) {
        return fail(stage, "no_examples_attached", agreedExamples ? `${agreedExamples} agreed numeric examples did not attach to any measurement` : examples.reason);
      }
      const mismatch = host.examples.some((e) => !e.pass) || host.checks.some((c) => !c.pass && c.name.startsWith("oracle_"));
      return fail(stage, mismatch ? "decode_mismatch" : classifyRecorded(examples.reason), examples.reason);
    }
    return result("gate", "host_pass", null, `${contact.reason}; ${examples.basis ?? "examples gate passed"}`);
  } catch (error) {
    // Don't repeat arbitrary corpus contents, paths, or raw compiler logs in reports.
    const reason = error instanceof Error ? error.message : "unknown error";
    return cannot(stage, timedOut(reason) ? "The replay timed out" : `Replay could not complete ${stage} (missing, invalid or incompatible input)`, timedOut(reason) ? "timeout" : "other");
  }
}

function counts(rows: ReplayRow[]) {
  const byClass = Object.fromEntries(FAILURE_CLASSES.map((key) => [key, 0])) as Record<FailureClass, number>;
  const verdicts: Record<Verdict, number> = { host_pass: 0, not_proven: 0, cannot_judge: 0 };
  for (const row of rows) {
    if (row.failure_class) byClass[row.failure_class]++;
    verdicts[row.verdict]++;
  }
  return { verdicts, classes: byClass, without_bound_source_text: rows.filter((row) => !row.inputs.source_text).length };
}

function representativeRows(attempts: ReplayRow[]) {
  const grouped = new Map<string, ReplayRow[]>();
  for (const row of attempts) grouped.set(row.part, [...(grouped.get(row.part) ?? []), row]);
  const rank = ({ inputs }: ReplayRow) =>
    10 * (Number(inputs.firmware) + Number(inputs.driver !== "missing") + Number(inputs.circuit !== "missing"))
    + 2 * (Number(inputs.driver === "raw") + Number(inputs.circuit === "raw")) + Number(inputs.source_text);
  return [...grouped].sort(([a], [b]) => a.localeCompare(b)).map(([, rows]) => {
    // Pick the most complete inputs, never the best verdict. Stable attempt IDs break ties.
    const row = rows.sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id))[0];
    return { ...row, attempt_count: rows.length };
  });
}

const md = (s: string) => s.replace(/[&<>|`\\]/g, (c) => `&#${c.charCodeAt(0)};`);
function renderMarkdown(rows: ReturnType<typeof representativeRows>, summary: ReturnType<typeof counts>, seconds: number) {
  const out = ["# Offline replay bench", "", "Host-only replay of stored attempts. PlatformIO and atopile are not run; a host pass is not a production kit verdict.", "", "| Part | Attempts | Stage | Verdict | Class | First reason |", "| --- | ---: | --- | --- | --- | --- |"];
  for (const row of rows) out.push(`| ${md(row.part)} | ${row.attempt_count} | ${row.stage} | ${row.verdict} | ${row.failure_class ?? "—"} | ${md(row.reason)} |`);
  out.push("", `${rows.length} parts (${Object.entries(summary.verdicts).map(([k, n]) => `${k}: ${n}`).join(", ")}); ${seconds.toFixed(1)} s.`, `Representative rows without attempt-bound page text: ${summary.without_bound_source_text}/${rows.length}.`, "", "| Failure class | Parts |", "| --- | ---: |");
  for (const key of FAILURE_CLASSES) out.push(`| ${key} | ${summary.classes[key]} |`);
  return `${out.join("\n")}\n`;
}

type ClassLabel = string | null;

export function compareClasses(before: Map<string, ClassLabel>, after: Map<string, ClassLabel>, parts?: Set<string>) {
  const all = [...new Set([...before.keys(), ...after.keys()])].filter((part) => !parts || parts.has(part)).sort();
  return all.flatMap((part) => {
    const from = before.get(part);
    const to = after.get(part);
    if (from === to) return [];
    return [{ part, from: from === undefined ? "absent" : from ?? "host_pass", to: to === undefined ? "absent" : to ?? "host_pass" }];
  });
}

function readComparison(path: string) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; sha?: unknown; rows?: unknown; parts?: unknown };
    if (value.version !== 1 || typeof value.sha !== "string" || !/^[a-f0-9]{40,64}$/.test(value.sha) || !Array.isArray(value.rows)) throw new Error();
    const scope = Array.isArray(value.parts) && value.parts.length ? new Set(value.parts.map((part: unknown) => {
      if (typeof part !== "string" || !part) throw new Error();
      return normaliseMpn(part);
    })) : undefined;
    const classes = new Map<string, ClassLabel>();
    for (const row of value.rows) {
      if (typeof row?.part !== "string" || !row.part || !(row.failure_class === null || (typeof row.failure_class === "string" && /^[a-z_]+$/.test(row.failure_class)))) throw new Error();
      const part = normaliseMpn(row.part);
      if (classes.has(part)) throw new Error();
      classes.set(part, row.failure_class);
    }
    return { sha: value.sha, classes, scope };
  } catch {
    throw new Error("--compare requires a valid v1 replay-bench JSON report");
  }
}

function renderComparison(sha: string, changes: ReturnType<typeof compareClasses>) {
  const lines = ["", `## Class changes vs ${sha.slice(0, 12)}`, ""];
  if (!changes.length) lines.push("No class changes in the selected parts.");
  else {
    lines.push("| Part | Before | Now |", "| --- | --- | --- |");
    for (const change of changes) lines.push(`| ${md(change.part)} | ${md(change.from)} | ${md(change.to)} |`);
  }
  return `\n${lines.join("\n")}\n`;
}

async function main(args: string[]) {
  let corpus = process.env.REPLAY_CORPUS ?? join(homedir(), "arctic-wt", "corpus");
  let jobs = 2;
  let oldPath: string | undefined;
  const selected = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: pnpm exec tsx scripts/replay-bench.ts [-j1|-j2] [--corpus DIR] [--parts MPN[,MPN…]] [--compare OLD.json]");
      return;
    }
    if (arg === "--corpus" && args[i + 1] && !args[i + 1].startsWith("-")) corpus = args[++i];
    else if (arg === "--compare" && args[i + 1] && !args[i + 1].startsWith("-")) oldPath = args[++i];
    else if (arg === "--parts") {
      const parts: string[] = [];
      while (args[i + 1] && !args[i + 1].startsWith("-")) parts.push(...args[++i].split(",").map(normaliseMpn).filter(Boolean));
      if (!parts.length) throw new Error("--parts requires at least one part number");
      for (const part of parts) selected.add(part);
    } else if (arg === "-j" && /^[12]$/.test(args[i + 1] ?? "")) jobs = Number(args[++i]);
    else if (/^-j[12]$/.test(arg)) jobs = Number(arg.slice(2));
    else throw new Error(`Unknown or invalid replay option: ${arg}`);
  }
  const discovered = discoverAttempts(resolve(corpus));
  const existing = new Set(discovered.map((attempt) => normaliseMpn(attempt.mpn)));
  const previous = oldPath ? readComparison(oldPath) : null;
  const unknown = [...selected].filter((part) => !existing.has(part) && !previous?.classes.has(part));
  if (unknown.length) throw new Error(`Part(s) not found: ${unknown.join(", ")}`);
  const all = selected.size ? discovered.filter((attempt) => selected.has(normaliseMpn(attempt.mpn))) : discovered;
  if (!all.length && !previous) throw new Error("No stored attempts found in the corpus");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const dirty = Boolean(execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], { encoding: "utf8" }).trim());
  const out = resolve("out/replay");
  const scratch = mkdtempSync(join(tmpdir(), "firstack-replay-"));
  const started = Date.now();
  const attempts = new Array<ReplayRow>(all.length);
  let next = 0;
  try {
    await Promise.all(Array.from({ length: jobs }, async () => {
      while (next < all.length) {
        const index = next++;
        attempts[index] = await replayAttempt(all[index], join(scratch, String(index)));
      }
    }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const rows = representativeRows(attempts);
  const summary = counts(rows);
  const seconds = (Date.now() - started) / 1000;
  const parts = [...selected].sort();
  const scope = previous?.scope && selected.size ? new Set([...selected].filter((part) => previous.scope?.has(part))) : previous?.scope ?? (selected.size ? selected : undefined);
  const comparison = previous ? {
    baseline_sha: previous.sha,
    changes: compareClasses(previous.classes, new Map(rows.map((row) => [row.part, row.failure_class])), scope),
  } : null;
  const markdown = renderMarkdown(rows, summary, seconds) + (comparison ? renderComparison(comparison.baseline_sha, comparison.changes) : "");
  // Subset runs must not overwrite the full baseline for this revision.
  const stem = parts.length ? `${sha}.parts-${createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 10)}` : sha;
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${stem}.json`), `${JSON.stringify({ version: 1, sha, dirty, seconds, mode: "host_only", parts, rows, summary, attempts, attempt_summary: counts(attempts), ...(comparison ? { comparison } : {}) }, null, 2)}\n`);
  writeFileSync(join(out, `${stem}.md`), markdown);
  process.stdout.write(markdown);
  console.error(`Replayed ${attempts.length} stored attempts; reports: out/replay/${stem}.{json,md}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Replay failed");
    process.exitCode = 1;
  });
}
