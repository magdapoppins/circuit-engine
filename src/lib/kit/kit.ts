// One kit for one part: facts, circuit (JSON, atopile text, drawing), driver, and the gate that is the product:
// "first contact" = the generated firmware reaches the part ON THE GENERATED CIRCUIT and decodes the datasheet's
// worked examples there. proven only when every gate part passes.
//
// A passing (or failing) base kit is kept in out/kit/<mpn>/base.json, so a mutation ("break it") reruns only
// the gates, in seconds, without a second datasheet read or driver generation.
import { randomBytes } from "node:crypto";
import { constants, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { extractSpec } from "../driver/extract";
import { hostTest, pioBuild } from "../driver/gate";
import type { LibraryFile } from "../driver/generate";
import { runDriver, safeName, type Evidence as DriverEvidence, type RunOptions } from "../driver/run";
import { hex, type Spec } from "../driver/spec";
import { fetchTyped } from "../keenable";
import { checkEmittedAto, type AtoCheck } from "./ato-check";
import { busFromCircuit, firmwareUse, specOnBus, type BusConfig } from "./bus";
import { checkCircuit, type Check } from "./checks";
import { buildCircuit, toAto, toSvg, type Circuit } from "./circuit";
import { judgeExamples, ONE_EXAMPLE_BASIS, type ExamplesBasis, type ExamplesGate } from "./examplesGate";
import { extractCircuitFacts, type CircuitFacts } from "./facts";
import { figureFallback, figureReaderOn } from "./figure";
import { fixedAddressFromDatasheet } from "./fixedaddr";
import { atoGate, collectGateEvidence, firstContact, type AtoResult, type Transaction } from "./gates";
import { applyMutation, MUTATIONS, MUTATION_LABEL, type Mutation } from "./mutate";
import { recordedReaderFor, type KitProvenance } from "./provenance";
import { readingFor } from "../reader/call";
import type { ReadingBlock } from "../reader/types";
import { parallelStages, runStage, stageSignal, StageTimeout } from "../run-stage";

export interface GatePart {
  pass: boolean;
  reason: string;
}

export interface KitGate {
  /** The driver builds for esp32dev (PlatformIO) and the circuit text compiles in the public ato CLI. */
  compile: GatePart & { driver: GatePart; circuit: GatePart & { skipped: boolean; ato: AtoResult | null } };
  /** Datasheet-consistency checks on the circuit. */
  checks: GatePart & { results: Check[] };
  /** The example sketch reaches the part on the bus the circuit configures. */
  firstContact: GatePart & { bus: BusConfig | null; tried: string[]; transactions: Transaction[]; ended: string };
  /** The datasheet's worked examples decode correctly through that same bus. */
  examples: ExamplesGate;
}

export { exampleContradiction, ONE_EXAMPLE_BASIS, type ExamplesBasis } from "./examplesGate";

/**
 * Measured once per generated kit: planted driver faults the gate rejected or let through, the maker's current
 * datasheet revision against the one read, the timing facts used, and a note for the verdict.
 */
export type GateStrength = Awaited<ReturnType<typeof collectGateEvidence>>;

export interface KitEvidence {
  mpn: string;
  mutate: Mutation | null;
  /** What the mutation changed; null when it does not apply to this part. */
  mutation_applied: string | null;
  proven: boolean;
  verdict: string;
  /** Every gate part that failed, most specific first. */
  failed: { gate: keyof KitGate; reason: string }[];
  address: string | null;
  datasheet_url: string | null;
  date: string;
  seconds: { total: number; driver: number; circuit_facts: number; gates: number };
  keenable_usd: { driver: number; circuit: number; total: number };
  out_dir: string;
  simulated: string;
  /** Gate strength of the stored kit; null when it was not measured (kits generated before this existed, breaks). */
  strength: GateStrength | null;
  /** What the examples gate rested on when it passed ("1 datasheet example + formula check" is shown as such). */
  examples_basis?: ExamplesBasis;
  /** Set when the run ended before the gates could run: where it stopped and why. The gate parts then say "not run". */
  stopped_early?: { stage: "datasheet identity" | "generation" | "error"; reason: string };
  /** The address (or another fact a gate needs) could not be judged from the datasheet; never guessed. */
  cannot_judge?: string;
}

export interface KitRun {
  mpn: string;
  proven: boolean;
  facts: { driver: Spec | null; circuit: CircuitFacts | null };
  circuit: Circuit | null;
  ato: string | null;
  /** Optional, post-verdict compiler receipt. It never changes proof or billing. */
  ato_check?: AtoCheck;
  svg: string | null;
  driver: { files: LibraryFile[]; evidence: DriverEvidence | null };
  /** Price / stock / lifecycle line: built by another part of the product, not by the kit. */
  status?: unknown;
  /** READER=vision|both only: how the datasheet's pages were read as images and voted on (docs/reader.md). Read-only. */
  reading?: ReadingBlock;
  /** Generation receipt and separately recorded figure reading, when known. */
  provenance?: KitProvenance;
  gate: KitGate;
  evidence: KitEvidence;
}

export interface KitOptions extends RunOptions {
  mutate?: Mutation;
  /** Rebuild the base kit even when one is cached. */
  fresh?: boolean;
  /** Reuse a finished driver run (a directory with spec.json, library/, evidence.json) instead of generating one. */
  driverDir?: string;
  /** Measure gate strength when a kit is generated (planted faults, maker revision). Default: on, off with driverDir. */
  strength?: boolean;
  /** Called as the run goes: the circuit as it will be run (after a mutation), then each gate part when it is decided. */
  onProgress?: (event: KitProgress) => void;
  /** Names this run's scratch directories (the job id); a random one otherwise. */
  workId?: string;
  /** What the document at a URL says it is (title, part numbers on its first page). Default: one typed read of the page. */
  identify?: (url: string) => Promise<DocumentIdentity | null>;
  /** The figure fallback for circuit facts (figure.ts); only called with FIGURE_READER=on. Tests inject one. */
  figure?: typeof figureFallback;
  /** Reads the datasheet text for a single stated address when no address table was agreed (fixedaddr.ts). */
  fixedAddress?: typeof fixedAddressFromDatasheet;
}

/** What a datasheet says about itself on its first page. */
export interface DocumentIdentity {
  title: string | null;
  part_numbers: string[];
}

export type KitProgress =
  | { kind: "kit"; cached: boolean; generated_at: string | null; svg: string | null; mutation_applied: string | null }
  | { kind: "gate"; gate: keyof KitGate; pass: boolean; reason: string };

interface Base {
  mpn: string;
  spec: Spec | null;
  files: LibraryFile[];
  driver_evidence: DriverEvidence | null;
  driver_dir: string;
  circuit_facts: CircuitFacts | null;
  circuit_error: string | null;
  seconds: { driver: number; circuit_facts: number };
  keenable_usd: { driver: number; circuit: number };
  ato_cache: { text: string; result: AtoResult } | null;
  /** The document the kit was generated from, as it names itself; checked against the part number before storing. */
  document?: DocumentIdentity & { url: string };
  /** How strong the gate was on this kit, measured once when the kit was generated (see GateStrength). */
  strength?: GateStrength | null;
}

/**
 * One spelling per part: trimmed, uppercase, no inner spaces, every dash a hyphen. Applied where a part number
 * enters (POST, GET ?mpn=, the CLI through runKit) and so to the store's directory name.
 */
export const normaliseMpn = (input: string): string =>
  input.normalize("NFKC").replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, "-").replace(/\s+/g, "").toUpperCase();

/** Runs `work` after everything queued earlier under the same key (in this process) has ended. */
const queues = ((globalThis as { __kitQueues?: Map<string, Promise<unknown>> }).__kitQueues ??= new Map<string, Promise<unknown>>());
export function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const result = (queues.get(key) ?? Promise.resolve()).then(work, work);
  const tail = result.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return result;
}

/**
 * Is this document the part's datasheet? The part number has to be printed in its title or among the part numbers
 * on its first page: as itself (TMP117, also inside an orderable name like TMP117AIDRVR), as the base of the
 * number asked for (SHT40 for SHT40-AD1B), or as a family name with x for the varying characters (TMP117x, SHT4x).
 * A longer number that merely starts the same (TMP1075 for TMP107) is another part.
 */
export function documentIsAbout(mpn: string, document: DocumentIdentity): boolean {
  const wanted = normaliseMpn(mpn).replace(/[^A-Z0-9]/g, "");
  if (wanted.length < 3) return false;
  const texts = [document.title ?? "", ...document.part_numbers].filter((t) => typeof t === "string" && t.trim());
  const spelled = new RegExp(`(?<![A-Z0-9])${wanted.split("").join("[-_ ./]?")}(?![0-9])`);
  for (const text of texts) {
    if (spelled.test(text.toUpperCase())) return true;
    for (const token of text.split(/[^A-Za-z0-9]+/)) {
      const upper = token.toUpperCase();
      if (upper.length < 4 || !/[A-Z]/.test(upper) || !/[0-9]/.test(upper)) continue;
      // the number asked for carries an ordering suffix the document's name does not
      if (wanted.startsWith(upper) && /[A-Z]/.test(wanted[upper.length] ?? "")) return true;
      const family = /^(.*\d)(x+)$/i.exec(token);
      if (family) {
        const stem = family[1].toUpperCase();
        const rest = wanted.startsWith(stem) ? wanted.slice(stem.length) : null;
        if (rest !== null && (rest.length <= family[2].length || /[A-Z]/.test(rest[family[2].length]))) return true;
      }
    }
  }
  return false;
}

export const NOT_THIS_PART = "the document found is not this part's datasheet";

/** One typed read of the page: its title and the part numbers its first page names. null when it cannot be read. */
async function readIdentity(url: string): Promise<DocumentIdentity | null> {
  const schema = {
    type: "object",
    properties: {
      title: { type: "string", description: "the document's title exactly as printed at the top of its first page, including the part number(s)" },
      part_numbers: { type: "array", items: { type: "string" }, description: "every part number this datasheet covers, as printed on its first page (for example TMP117, TMP117x, SHT40)" },
    },
  };
  try {
    const [page] = await fetchTyped<{ title?: unknown; part_numbers?: unknown }>([url], schema, { maxChars: 20_000, timeoutMs: 120_000, retries: 1 });
    if (!page || page.error) return null;
    const titles = [page.structured?.title, page.title].filter((t): t is string => typeof t === "string" && !!t.trim());
    const numbers = Array.isArray(page.structured?.part_numbers) ? page.structured.part_numbers.filter((n): n is string => typeof n === "string") : [];
    return titles.length || numbers.length ? { title: titles.join(" | ") || null, part_numbers: numbers } : null;
  } catch {
    return null;
  }
}

export const isMutation = (value: unknown): value is Mutation => typeof value === "string" && (MUTATIONS as readonly string[]).includes(value);

const round1 = (value: number) => Math.round(value * 10) / 10;
const SIMULATED = "Simulated bus; driver compiled for ESP32 (PlatformIO). The same source runs natively against a sensor model built from the same datasheet reading.";
const SIMULATION_METHOD = "The proof uses a simulated bus, an ESP32 build (PlatformIO), and a native run of the same source against a sensor model built from the same datasheet reading.";

function readLibrary(dir: string): LibraryFile[] {
  const files: LibraryFile[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at)) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push({ path: relative(dir, path), content: readFileSync(path, "utf8") });
    }
  };
  if (existsSync(dir)) walk(dir);
  return files;
}

class DatasheetMismatch extends Error {
  constructor(readonly url: string) { super(NOT_THIS_PART); }
}

async function buildBase(mpn: string, outDir: string, options: KitOptions, log: (line: string) => void): Promise<Base> {
  const driverRoot = join(dirname(outDir), "_driver");
  const driverDir = join(driverRoot, safeName(mpn));
  let files: LibraryFile[] = [];
  let driverEvidence: DriverEvidence | null = null;
  const extraction = options.driverDir ? null : await runStage("extract driver facts", 180_000, () => extractSpec(mpn, options));
  let spec = extraction?.spec ?? null;
  if (options.driverDir) {
    // A replay of stored driver files uses its own staging directory.
    rmSync(driverDir, { recursive: true, force: true });
    cpSync(resolve(options.driverDir), driverDir, { recursive: true, mode: constants.COPYFILE_FICLONE });
    const read = <T>(name: string): T | null => (existsSync(join(driverDir, name)) ? (JSON.parse(readFileSync(join(driverDir, name), "utf8")) as T) : null);
    spec = read<Spec>("spec.json");
    driverEvidence = read<DriverEvidence>("evidence.json");
    files = readLibrary(join(driverDir, "library"));
    log(`driver: reused ${driverDir} (${driverEvidence?.proven ? "proven" : "not proven"} by the driver gate)`);
  }
  let document: Base["document"];
  if (spec) {
    const url = spec.datasheet_url;
    const identity = await runStage("confirm datasheet identity", 75_000, () => (options.identify ?? readIdentity)(url));
    if (!identity || !documentIsAbout(mpn, identity)) {
      log(`datasheet identity: ${identity ? `the document names ${[identity.title, ...identity.part_numbers].filter(Boolean).join(", ").slice(0, 160)}` : "could not be read"}; not ${mpn}. Nothing stored.`);
      throw new DatasheetMismatch(url);
    }
    document = { ...identity, url };
    log(`datasheet identity: the document names ${mpn}`);
  }
  const onSheet = spec;
  const [driver, circuit] = await parallelStages(
    async () => extraction && runDriver(mpn, { ...options, outRoot: driverRoot, log }, extraction),
    async () => onSheet && readCircuitFacts(mpn, onSheet, outDir, options, log),
  );
  if (driver) ({ files, evidence: driverEvidence } = driver);
  return {
    mpn, spec, files, driver_evidence: driverEvidence, driver_dir: driverDir, document,
    circuit_facts: circuit?.facts ?? null, circuit_error: circuit?.error ?? (spec ? null : "no datasheet could be read"),
    seconds: { driver: driverEvidence?.seconds.total ?? 0, circuit_facts: round1(circuit?.seconds ?? 0) },
    keenable_usd: { driver: driverEvidence?.keenable?.usd ?? 0, circuit: circuit?.usd ?? 0 },
    ato_cache: null,
  };
}

async function readCircuitFacts(mpn: string, spec: Spec, outDir: string, options: KitOptions, log: (line: string) => void) {
  return runStage("extract circuit facts", 180_000, async () => {
    const started = Date.now();
    const extraction = await extractCircuitFacts(mpn, spec.datasheet_url, log);
    stageSignal()?.throwIfAborted();
    let circuitFacts = extraction.facts;
    // Values printed only in the application circuit drawing: asked of the page reader, only for what is empty.
    if (circuitFacts && figureReaderOn()) {
      try {
        const facts = circuitFacts;
        const result = await runStage("read application figures", 90_000, () => (options.figure ?? figureFallback)(facts, { log }));
        circuitFacts = result.record ? { ...result.facts, figure: result.record } : result.facts;
      } catch (error) {
        if (error instanceof StageTimeout) throw error;
        log(`figure reading did not run (${String(error instanceof Error ? error.message : error).slice(0, 160)}); the text readings stand`);
      }
    }
    // A fixed-address part without an address table: take the one address its text states, or say why not.
    if (circuitFacts && !circuitFacts.address_table.length && !circuitFacts.pins.some((pin) => pin.role === "address")) {
      const stated = await runStage("read fixed address from datasheet", 75_000, () => (options.fixedAddress ?? fixedAddressFromDatasheet)(spec.datasheet_url, { outDir, log }));
      if ("found" in stated && spec.i2c_addresses.length && !spec.i2c_addresses.includes(stated.found.address)) {
        circuitFacts = { ...circuitFacts, address_cannot_judge: `the datasheet has no address table; its text states ${hex(stated.found.address)} (page ${stated.found.page}) but the driver readings agreed on ${spec.i2c_addresses.map((a) => hex(a)).join(", ")}; none chosen` };
      } else if ("found" in stated) {
        circuitFacts = { ...circuitFacts, address_table: [{ address: stated.found.address, straps: {}, variant: null, source: stated.found.source }] };
      } else circuitFacts = { ...circuitFacts, address_cannot_judge: stated.cannot_judge };
      log(`fixed address: ${"found" in stated ? `${hex(stated.found.address)} from ${stated.found.source}` : `cannot judge: ${stated.cannot_judge}`}`);
    }
    stageSignal()?.throwIfAborted();
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "circuit-raw-runs.json"), JSON.stringify(extraction.raw_runs, null, 1));
    if (circuitFacts) log(`circuit facts: ${circuitFacts.agreed} agreed, ${circuitFacts.disputed.length} disputed, ${circuitFacts.pins.length} pins, ${circuitFacts.address_table.length} address(es)`);
    return { facts: circuitFacts, error: extraction.error, seconds: (Date.now() - started) / 1000, usd: extraction.keenable_usd };
  });
}

const part = (pass: boolean, reason: string): GatePart => ({ pass, reason });

/** When the stored kit was made: the last datasheet read (base.json itself is rewritten when the atopile result is cached). */
export const generatedAt = (base: Pick<Base, "circuit_facts" | "spec">, basePath: string): string | null =>
  base.circuit_facts?.fetched_at ?? base.spec?.fetched_at ?? (existsSync(basePath) ? statSync(basePath).mtime.toISOString() : null);

export interface StoredKit {
  mpn: string;
  generated_at: string | null;
  facts: { driver: Spec | null; circuit: CircuitFacts | null };
  /** The circuit JSON the drawing is made from (same shape as a run's `result.circuit`). */
  circuit: Circuit | null;
  svg: string | null;
  ato: string | null;
  driver: { files: LibraryFile[] };
  /** What the driver's own gate said when the kit was generated. */
  driver_verdict: string | null;
  provenance?: KitProvenance;
}

/** A generation receipt follows the chosen source in the stored base; recorded figure readings stay separate. */
function kitProvenance(base: Base): KitProvenance | undefined {
  const generator = base.files.length ? base.driver_evidence?.generator : undefined;
  const reader = recordedReaderFor(base.mpn, base.spec?.datasheet_url);
  return generator || reader ? { ...(generator ? { generator } : {}), ...(reader ? { reader } : {}) } : undefined;
}

/** True when a kit for this part is stored (generated earlier), without reading it. */
export function hasStoredKit(mpn: string, outRoot?: string): boolean {
  return existsSync(join(resolve(outRoot ?? join(process.cwd(), "out", "kit"), safeName(mpn)), "base.json"));
}

/** The kit generated earlier for this part, without running anything: facts, drawing and driver for the idle screen. */
export function readStoredKit(mpn: string, outRoot?: string): StoredKit | null {
  const basePath = join(resolve(outRoot ?? join(process.cwd(), "out", "kit"), safeName(normaliseMpn(mpn))), "base.json");
  if (!existsSync(basePath)) return null;
  const base = JSON.parse(readFileSync(basePath, "utf8")) as Base;
  const circuit = base.spec && base.circuit_facts ? buildCircuit(base.spec, base.circuit_facts) : null;
  const provenance = kitProvenance(base);
  return {
    mpn: base.mpn,
    generated_at: generatedAt(base, basePath),
    facts: { driver: base.spec, circuit: base.circuit_facts },
    circuit,
    svg: circuit ? toSvg(circuit, "generated circuit, not run yet") : null,
    ato: circuit ? toAto(circuit) : null,
    driver: { files: base.files },
    driver_verdict: base.driver_evidence?.verdict ?? null,
    ...(provenance ? { provenance } : {}),
  };
}

/**
 * The breaks and probes that change something on the stored kit of this part (the others would run the unbroken
 * kit). null when no kit is stored.
 */
export function applicableMutations(mpn: string, outRoot?: string): Mutation[] | null {
  const basePath = join(resolve(outRoot ?? join(process.cwd(), "out", "kit"), safeName(normaliseMpn(mpn))), "base.json");
  if (!existsSync(basePath)) return null;
  const base = JSON.parse(readFileSync(basePath, "utf8")) as Base;
  if (!base.spec || !base.circuit_facts) return [];
  const circuit = buildCircuit(base.spec, base.circuit_facts);
  return MUTATIONS.filter((mutation) => applyMutation(mutation, circuit, base.files).applied !== null);
}

/**
 * Where a run that stored no kit leaves its evidence: beside the store, never in it (the store holds only kits
 * whose document was checked): `<store>-attempts/<part>/evidence.json`, one file per part, newest attempt.
 */
export const attemptDir = (outDir: string) => join(`${dirname(outDir)}-attempts`, basename(outDir));

/** Partial evidence with the stop reason, for a run that ended before a kit was stored. Best effort. */
export function writePartialEvidence(outDir: string, evidence: KitEvidence, gate: KitGate | null): void {
  try {
    const dir = attemptDir(outDir);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "evidence.json"), JSON.stringify({ ...evidence, partial: true, ...(gate ? { gate } : {}) }, null, 1));
  } catch {
    // the run's own result still carries the evidence
  }
}

/** The answer when no kit could be built for the part: nothing of the document read is passed on as the part's. */
function refusedRun(mpn: string, mutate: Mutation | null, reason: string, datasheetUrl: string | null, started: number, outDir: string, stopped: "datasheet identity" | "error" = "datasheet identity", timeout = false): KitRun {
  const no = part(false, reason);
  const gate: KitGate = {
    compile: { ...no, driver: no, circuit: { ...no, skipped: false, ato: null } },
    checks: { ...no, results: [] },
    firstContact: { ...no, bus: null, tried: [], transactions: [], ended: "not run" },
    examples: { ...no, passed: 0, total: 0, results: [] },
  };
  const evidence: KitEvidence = {
    mpn, mutate, mutation_applied: null, proven: false, verdict: `not proven: ${reason}`,
    failed: (["firstContact", "compile", "checks", "examples"] as const).map((name) => ({ gate: name, reason })),
    address: null, datasheet_url: datasheetUrl, date: new Date().toISOString().slice(0, 10),
    seconds: { total: round1((Date.now() - started) / 1000), driver: 0, circuit_facts: 0, gates: 0 },
    keenable_usd: { driver: 0, circuit: 0, total: 0 }, out_dir: attemptDir(outDir), simulated: SIMULATION_METHOD, strength: null,
    stopped_early: { stage: stopped, reason },
    ...(timeout ? { cannot_judge: reason } : {}),
  };
  writePartialEvidence(outDir, evidence, gate);
  return { mpn, proven: false, facts: { driver: null, circuit: null }, circuit: null, ato: null, svg: null, driver: { files: [], evidence: null }, gate, evidence };
}

/**
 * One run. Runs of the same part take turns (in this process): they share the stored kit, its atopile and
 * PlatformIO directories and its evidence files. The two host programs are built in a directory of this run's own.
 */
export function runKit(rawMpn: string, options: KitOptions = {}): Promise<KitRun> {
  const mpn = normaliseMpn(rawMpn);
  const outDir = resolve(options.outRoot ?? join(process.cwd(), "out", "kit"), safeName(mpn));
  const started = Date.now();
  return runStage("kit run (including queue)", 900_000, () => inTurn(`kit:${outDir}`, async () => {
    stageSignal()?.throwIfAborted(); // A request cancelled in the queue must not run when its turn arrives.
    return runKitInTurn(mpn, outDir, options);
  }), options.log).catch((error: unknown) => {
    if (error instanceof StageTimeout) {
      const reason = `cannot judge: ${error.message}`;
      return refusedRun(mpn, options.mutate ?? null, reason, null, started, outDir, "error", true);
    }
    const reason = `the run ended early: ${String(error instanceof Error ? error.message : error).slice(0, 300)}`;
    refusedRun(mpn, options.mutate ?? null, reason, null, started, outDir, "error");
    throw error;
  });
}

async function runKitInTurn(mpn: string, outDir: string, options: KitOptions): Promise<KitRun> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const basePath = join(outDir, "base.json");
  const workId = safeName(options.workId ?? `run_${randomBytes(6).toString("hex")}`);
  // Evidence files go beside the stored kit; a run that stored no kit keeps them in its scratch directory.
  const scratch = join(outDir, "_work", workId);
  let home = outDir;
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(home, path)), { recursive: true });
    writeFileSync(join(home, path), content);
  };
  const dropScratch = () => {
    rmSync(scratch, { recursive: true, force: true });
    try {
      if (!readdirSync(dirname(scratch)).length) rmSync(dirname(scratch), { recursive: true, force: true });
      if (!readdirSync(outDir).length) rmSync(outDir, { recursive: true, force: true });
    } catch {
      // another process has a run of this part going, or nothing was written
    }
  };

  // A stored kit is one with a datasheet reading and a driver. What an older failed generation left is not one.
  let base = !options.fresh && existsSync(basePath) ? (JSON.parse(readFileSync(basePath, "utf8")) as Base) : null;
  if (base && !(base.spec && base.files.length)) base = null;
  const cached = !!base;
  if (base) log(`base kit: reused ${basePath}`);
  else {
    // A generation is built beside the store and moved in only when the document read is this part's datasheet
    // and a driver came out of it. Until then the stored kit (if any) is untouched, and stays if this one fails.
    const stage = join(dirname(outDir), "_staging", workId);
    const staged = join(stage, safeName(mpn));
    try {
      base = await buildBase(mpn, staged, options, log);
      stageSignal()?.throwIfAborted();
      if (base.spec && base.files.length) {
        const driverHome = join(dirname(outDir), "_driver", safeName(mpn));
        rmSync(outDir, { recursive: true, force: true });
        rmSync(driverHome, { recursive: true, force: true });
        mkdirSync(dirname(driverHome), { recursive: true });
        if (existsSync(staged)) renameSync(staged, outDir);
        if (existsSync(base.driver_dir)) renameSync(base.driver_dir, driverHome);
        base.driver_dir = driverHome;
        write("base.json", JSON.stringify(base, null, 1));
      } else {
        home = scratch;
        log("base kit: no driver came out of this generation; not stored, the next run tries again");
      }
    } catch (error) {
      if (error instanceof DatasheetMismatch) return refusedRun(mpn, options.mutate ?? null, NOT_THIS_PART, error.url, started, outDir);
      throw error;
    } finally {
      rmSync(stage, { recursive: true, force: true });
      try {
        if (!readdirSync(dirname(stage)).length) rmSync(dirname(stage), { recursive: true, force: true });
      } catch {
        // another generation is using the staging directory
      }
    }
  }
  const gatesStarted = Date.now();
  const { spec } = base;
  const mutate = options.mutate ?? null;
  const runDir = mutate ? join("mutations", mutate) : "run";
  const date = new Date().toISOString().slice(0, 10);

  let circuit = spec && base.circuit_facts ? buildCircuit(spec, base.circuit_facts) : null;
  let files = base.files;
  let applied: string | null = null;
  let driverChanged = false;
  if (mutate && circuit) {
    const mutated = applyMutation(mutate, circuit, files);
    ({ circuit, files, applied } = mutated);
    driverChanged = mutated.driver_changed;
    log(`mutation ${mutate}: ${applied ?? "does not apply to this part"}`);
  }
  const emit = (gate: keyof KitGate, decided: GatePart) => options.onProgress?.({ kind: "gate", gate, pass: decided.pass, reason: decided.reason });
  options.onProgress?.({ kind: "kit", cached, generated_at: generatedAt(base, basePath), svg: circuit ? toSvg(circuit, "run in progress") : null, mutation_applied: applied });

  // Circuit compilation, a changed ESP32 build, and the native proof do not consume one another's outputs.
  const active = base;
  const ato = circuit ? toAto(circuit) : null;
  const compileDriver = async (): Promise<GatePart> => {
    if (!files.length) return part(false, active.driver_evidence?.reason ?? "no driver was generated");
    if (!driverChanged) return part(active.driver_evidence?.compiled === true, active.driver_evidence?.compiled ? "the driver and its example sketch build for esp32dev (PlatformIO)" : "the driver does not compile for esp32dev");
    const built = await pioBuild(join(scratch, "pio"), files);
    return part(built.ok, built.ok ? "the changed driver still builds for esp32dev (PlatformIO)" : "the changed driver does not compile for esp32dev");
  };
  const compileCircuit = async (): Promise<KitGate["compile"]["circuit"]> => {
    let atoResult: AtoResult | null = null;
    if (ato) {
      const mutatedCache = join(home, runDir, "ato-result.json");
      const kept = mutate && existsSync(mutatedCache) ? (JSON.parse(readFileSync(mutatedCache, "utf8")) as { text: string; result: AtoResult }) : null;
      if (active.ato_cache?.text === ato) atoResult = active.ato_cache.result;
      else if (kept?.text === ato) {
        atoResult = kept.result;
        log("atopile: this exact circuit text was compiled earlier; result reused");
      } else {
        atoResult = await atoGate(join(home, runDir, "ato"), ato);
        stageSignal()?.throwIfAborted();
        if (mutate && atoResult.installed) write(join(runDir, "ato-result.json"), JSON.stringify({ text: ato, result: atoResult }));
        if (!mutate && atoResult.installed && home === outDir) {
          active.ato_cache = { text: ato, result: atoResult };
          write("base.json", JSON.stringify(active, null, 1));
        }
      }
      log(`atopile: ${atoResult.detail}`);
    }
    return { ...part(atoResult ? atoResult.pass !== false : false, atoResult?.detail ?? active.circuit_error ?? "no circuit could be built from the datasheet"), skipped: atoResult?.pass === null, ato: atoResult };
  };

  // --- checks ---
  const results = circuit ? checkCircuit(circuit) : [];
  const failedChecks = results.filter((c) => !c.pass);
  const checks: KitGate["checks"] = {
    ...part(
      !!circuit && !failedChecks.length,
      !circuit ? (base.circuit_error ?? "no circuit could be built from the datasheet") : failedChecks.length ? failedChecks.map((c) => `${c.name}: ${c.detail}`).join("; ") : `${results.length} datasheet-consistency checks pass`,
    ),
    results,
  };
  emit("checks", checks);

  // First contact and the examples use the generated circuit's bus. Once their native baseline is known,
  // mutation scoring can begin without waiting for the unrelated circuit compiler.
  const onCircuit = circuit;
  const executeNative = async () => {
    const reason = !files.length ? active.driver_evidence?.reason ?? "no driver was generated" : "no circuit and driver to run";
    if (!spec || !onCircuit || !files.length) {
      const contactGate: KitGate["firstContact"] = { ...part(false, reason), bus: null, tried: [], transactions: [], ended: "not run" };
      const examples: KitGate["examples"] = { ...part(false, files.length ? "not run" : reason), passed: 0, total: spec?.worked_examples.length ?? 0, results: [] };
      emit("firstContact", contactGate);
      emit("examples", examples);
      return { contactGate, examples };
    }
    const bus = busFromCircuit(onCircuit, spec, firmwareUse(files));
    log(`bus from circuit: ${bus.device_answers ? `device answers at ${hex(bus.address!)} (${bus.straps})` : `device silent: ${bus.faults.map((f) => f.code).join(", ")}`}`);
    const [contact, host] = await parallelStages(
      () => firstContact(join(scratch, "contact"), spec, files, bus),
      () => hostTest(join(scratch, "host"), specOnBus(spec, bus), files),
    );
    stageSignal()?.throwIfAborted();
    write(join(runDir, "contact.log"), contact.log);
    write(join(runDir, "host.log"), host.log);
    const contactGate: KitGate["firstContact"] = { ...part(contact.pass, contact.reason), bus, tried: contact.tried.map((a) => hex(a)), transactions: contact.transactions.slice(0, 16), ended: contact.ended };
    const examples = await judgeExamples(spec, files, bus, host, contact.pass, date, log);
    emit("firstContact", contactGate);
    emit("examples", examples);
    let strength: GateStrength | undefined;
    if (!cached && !mutate && home === outDir && (options.strength ?? !options.driverDir)) {
      try {
        strength = await runStage("mutation checks and evidence", 120_000, () => collectGateEvidence({
          dir: join(outDir, runDir, "driver-mutations"), spec, circuit: onCircuit, files, contact, host,
          compiled: active.driver_evidence?.compiled === true, checks: results,
        }));
      } catch (error) {
        if (error instanceof StageTimeout) throw error;
        log(`gate strength: not measured (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    return { contactGate, examples, strength };
  };
  const [compile, { contactGate, examples, strength: measured }] = await runStage("kit proof gates", 300_000, () => parallelStages(
    async (): Promise<KitGate["compile"]> => {
      const [driver, compiledCircuit] = await parallelStages(compileDriver, compileCircuit);
      const result = { ...part(driver.pass && compiledCircuit.pass, driver.pass ? compiledCircuit.reason : driver.reason), driver, circuit: compiledCircuit };
      emit("compile", result);
      return result;
    },
    executeNative,
  )).catch((error: unknown) => { if (home !== outDir) dropScratch(); throw error; })
    .finally(() => { if (home === outDir) dropScratch(); });
  if (measured) {
    base.strength = measured;
    write("base.json", JSON.stringify(base, null, 1));
    log(`gate strength: ${measured.mutation_score.rejected} of ${measured.mutation_score.planted} planted driver faults rejected`);
  }
  const gate: KitGate = { compile, checks, firstContact: contactGate, examples };
  const order: (keyof KitGate)[] = ["firstContact", "compile", "checks", "examples"];
  const failed = order.filter((name) => !gate[name].pass).map((name) => ({ gate: name, reason: gate[name].reason }));
  const proven = failed.length === 0;
  const address = contactGate.bus?.address != null ? hex(contactGate.bus.address) : null;
  const gateName: Record<keyof KitGate, string> = { firstContact: "first contact failed", compile: "compile failed", checks: "circuit check failed", examples: "datasheet examples failed" };
  const circuitWords = compile.circuit.skipped
    ? "Circuit: draft; passes our datasheet-consistency checks. Compiler acceptance is reported separately."
    : "Circuit: draft; compiles in atopile and passes our datasheet-consistency checks.";
  const strength = base.strength ?? null;
  const note = strength?.verdict_note ? ` Note: ${strength.verdict_note}` : "";
  const verdict = proven
    ? `proven against the datasheet in simulation, ${date}: the generated driver reached the part at ${address} on the generated circuit and ${examples.basis === ONE_EXAMPLE_BASIS ? `passed on "${ONE_EXAMPLE_BASIS}" (one worked example was agreed from the datasheet; the conversion was checked on all 65,536 raw words)` : examples.basis === "datasheet CRC example + formula checks" ? `passed on "${examples.basis}" (${examples.passed} worked numeric example(s); the printed CRC vector, corrupt-frame rejection and independent conversion checks passed)` : `decoded ${examples.passed} datasheet examples`} (${spec!.datasheet_url}). ${circuitWords}${note}`
    : `not proven: ${gateName[failed[0].gate]}: ${failed[0].reason}`;

  const svg = circuit ? toSvg(circuit, proven ? "first contact proven in simulation" : "NOT PROVEN") : null;
  const evidence: KitEvidence = {
    mpn,
    mutate,
    mutation_applied: applied,
    proven,
    verdict,
    failed,
    address,
    datasheet_url: spec?.datasheet_url ?? null,
    date,
    seconds: {
      total: round1(cached ? (Date.now() - started) / 1000 : (Date.now() - started) / 1000 + (options.driverDir ? base.seconds.driver : 0)),
      driver: base.seconds.driver,
      circuit_facts: base.seconds.circuit_facts,
      gates: round1((Date.now() - gatesStarted) / 1000),
    },
    keenable_usd: { ...base.keenable_usd, total: Number((base.keenable_usd.driver + base.keenable_usd.circuit).toFixed(4)) },
    out_dir: home === outDir ? join(outDir, runDir) : attemptDir(outDir),
    simulated: proven ? SIMULATED : SIMULATION_METHOD,
    strength,
    ...(examples.basis ? { examples_basis: examples.basis } : {}),
    ...(circuit?.datasheet.address_cannot_judge ? { cannot_judge: circuit.datasheet.address_cannot_judge } : {}),
    ...(!files.length ? { stopped_early: { stage: "generation" as const, reason: base.driver_evidence?.reason ?? (spec ? "no driver was generated" : "no datasheet could be read") } } : {}),
  };
  if (circuit) write(join(runDir, "circuit.json"), JSON.stringify(circuit, null, 1));
  if (ato) write(join(runDir, "circuit.ato"), ato);
  if (svg) write(join(runDir, "circuit.svg"), svg);
  write(join(runDir, "evidence.json"), JSON.stringify({ ...evidence, gate }, null, 1));
  try { writeFileSync(join(home, runDir, "i2c-simulated.sr"), (await import("./sigrok")).encodeSigrok(contactGate.transactions)); } catch { log("simulated I2C trace export unavailable"); }
  if (home !== outDir) {
    writePartialEvidence(outDir, evidence, gate);
    dropScratch();
  }
  // This pinned headless check is a separate receipt, not a component of the paid verdict.
  const atoCheck = proven && ato ? await checkEmittedAto(ato) : undefined;
  if (atoCheck) {
    log(`atopile acceptance (advisory): ${atoCheck.ok === true ? "pass" : atoCheck.ok === false ? "fail" : "skipped"}${atoCheck.version ? ` (${atoCheck.version})` : ""}${atoCheck.reason ? `: ${atoCheck.reason}` : ""}`);
    try { write(join(runDir, "ato-check.json"), JSON.stringify(atoCheck, null, 2)); } catch { /* The run result still carries the receipt. */ }
  }
  const reading = readingFor(mpn, spec?.datasheet_url);
  const provenance = kitProvenance(base);
  return { mpn, proven, facts: { driver: spec, circuit: base.circuit_facts }, circuit, ato, ...(atoCheck ? { ato_check: atoCheck } : {}), svg, driver: { files, evidence: base.driver_evidence }, gate, evidence, ...(reading ? { reading } : {}), ...(provenance ? { provenance } : {}) };
}

export function summaryLine(run: KitRun): string {
  const lamp = (g: GatePart) => (g.pass ? "pass" : "FAIL");
  const e = run.evidence;
  return `${e.mpn}${e.mutate ? ` [${e.mutate}: ${e.mutation_applied ?? "n/a"}]` : ""}: ${run.proven ? "PROVEN" : "NOT PROVEN"} | compile ${lamp(run.gate.compile)} | checks ${lamp(run.gate.checks)} | first contact ${lamp(run.gate.firstContact)} | examples ${run.gate.examples.passed}/${run.gate.examples.total} ${lamp(run.gate.examples)} | gates ${e.seconds.gates} s, total ${e.seconds.total} s | Keenable $${e.keenable_usd.total.toFixed(3)} | ${e.verdict}`;
}

export { MUTATIONS, MUTATION_LABEL, type Mutation };
