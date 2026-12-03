// Offline corpus reader. Everything returned here is replay input, not a public report.
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Extraction } from "../src/lib/driver/extract";
import { REQUIRED_FILES, type LibraryFile } from "../src/lib/driver/generate";
import type { Spec } from "../src/lib/driver/spec";
import type { CircuitFacts } from "../src/lib/kit/facts";
import type { DocumentIdentity } from "../src/lib/kit/kit";

export interface Attempt {
  id: string;
  mpn: string;
  kitDir?: string;
  driverDir?: string;
  recordedReason?: string;
}

type JsonObject = Record<string, unknown>;
type RawRun = Extraction["raw_runs"][number];

export interface ReplayInputs {
  savedSpec?: Spec;
  rawDriver?: RawRun[];
  rawCircuit?: RawRun[];
  savedCircuitFacts?: CircuitFacts;
  document?: DocumentIdentity;
  files: LibraryFile[];
  extractionSource?: string;
  pageTexts?: string[];
}
const JSON_LIMIT = 4 * 1024 * 1024;
const TEXT_LIMIT = 256 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });
const binaryControl = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const text = (value: unknown) => typeof value === "string" && value.length ? value : undefined;
const record = (value: unknown): JsonObject | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : undefined;
const missing = (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT";

// Treat symlinks and special files as absent, including any intermediate directories.
function localStat(path: string): ReturnType<typeof lstatSync> | undefined {
  const parent = dirname(path);
  if (parent !== path && !localStat(parent)?.isDirectory()) return undefined;
  try {
    const stat = lstatSync(path);
    return stat.isSymbolicLink() ? undefined : stat;
  } catch (err) {
    if (!missing(err)) throw err;
  }
}

function readText(path: string, limit: number, json: boolean): string | undefined {
  const stat = localStat(path);
  if (!stat?.isFile()) return undefined;
  const bad = () => {
    if (json) throw new Error(`Not bounded UTF-8 JSON: ${basename(path)}`);
    return undefined;
  };
  if (stat.size > limit) return bad();
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let content: Buffer;
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size > limit) return bad();
    // Read at most the observed size plus one byte; reject a file that grows during the read.
    const bytes = Buffer.allocUnsafe(opened.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used > opened.size) return bad();
    content = bytes.subarray(0, used);
  } finally {
    closeSync(fd);
  }
  let decoded: string;
  try {
    decoded = utf8.decode(content);
  } catch {
    return bad();
  }
  return binaryControl.test(decoded) ? bad() : decoded;
}

function jsonAt(dir: string | undefined, name: string): unknown {
  if (!dir) return undefined;
  const contents = readText(join(dir, name), JSON_LIMIT, true);
  if (contents === undefined) return undefined;
  try {
    return JSON.parse(contents) as unknown;
  } catch {
    // Do not surface parser errors: they can include pieces of the saved payload.
    throw new Error(`Malformed JSON: ${name}`);
  }
}

function objectAt(dir: string | undefined, name: string): JsonObject | undefined {
  const value = jsonAt(dir, name);
  if (value === undefined) return undefined;
  const obj = record(value);
  if (!obj) throw new Error(`Expected an object in ${name}`);
  return obj;
}

function directories(dir: string): string[] {
  if (!localStat(dir)?.isDirectory()) return [];
  return readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
    .map((entry) => join(dir, entry.name)).sort();
}

function pathLeaf(value: unknown): string | undefined {
  const leaf = text(value)?.split(/[\\/]+/).filter(Boolean).at(-1);
  return leaf && leaf !== "." && leaf !== ".." && !leaf.includes("\0") ? leaf : undefined;
}

function localDir(root: string, leaf: string | undefined): string | undefined {
  if (!leaf || leaf === "." || leaf === "..") return undefined;
  const path = join(root, leaf);
  return localStat(path)?.isDirectory() ? path : undefined;
}

function only(dirs: string[]): string | undefined {
  return dirs.length === 1 ? dirs[0] : undefined;
}

function safeMpn(mpn: string): string {
  return mpn.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60) || "part";
}

function baseMetadata(dir: string | undefined): JsonObject | undefined {
  try {
    return objectAt(dir, "base.json");
  } catch {
    // Inventory still includes a corrupt attempt. readInputs will report the error for that row.
    return undefined;
  }
}

function stagedAttempts(root: string, kitRoot: string): Attempt[] {
  return directories(join(kitRoot, "_staging")).flatMap((stage) =>
    directories(join(stage, "_driver")).flatMap((driverDir) => {
      if (!localStat(join(driverDir, "raw-runs.json"))?.isFile() && !localStat(join(driverDir, "spec.json"))?.isFile()) return [];
      const mpn = basename(driverDir);
      return [{ id: relative(root, driverDir).split(sep).join("/"), mpn, driverDir, kitDir: localDir(stage, mpn) }];
    }),
  );
}

function fleetAttempts(root: string, fleet: string): Attempt[] {
  const progress = objectAt(fleet, "progress.json");
  if (progress && !Array.isArray(progress.attempts)) throw new Error("Expected attempts in progress.json");
  const attempts: Attempt[] = ((progress?.attempts ?? []) as unknown[]).map((row, i) => {
    const entry = record(row);
    const mpn = text(entry?.mpn);
    const leaf = pathLeaf(entry?.workdir);
    if (!mpn || !leaf) throw new Error(`Invalid attempt at index ${i} in progress.json`);
    const workdir = join(fleet, leaf);
    const kitRoot = join(workdir, "kit");
    const driverRoot = join(kitRoot, "_driver");
    const kitDir = localDir(kitRoot, safeMpn(mpn))
      ?? only(directories(kitRoot).filter((dir) => localStat(join(dir, "base.json"))?.isFile()));
    const driverDir = localDir(driverRoot, pathLeaf(baseMetadata(kitDir)?.driver_dir))
      ?? localDir(driverRoot, safeMpn(mpn)) ?? only(directories(driverRoot));
    const result = record(entry?.result);
    const staged = driverDir ? undefined : stagedAttempts(root, kitRoot).find((attempt) => attempt.mpn === mpn);
    return { id: relative(root, workdir).split(sep).join("/"), mpn, kitDir: kitDir ?? staged?.kitDir, driverDir: driverDir ?? staged?.driverDir, recordedReason: recordedReason(result) };
  });
  // In-progress snapshots can have a completed artifact directory before progress.json is checkpointed.
  const listed = new Set(attempts.map(({ id }) => id));
  for (const dir of directories(fleet).filter((path) => basename(path).startsWith("part-"))) {
    const id = relative(root, dir).split(sep).join("/");
    if (listed.has(id)) continue;
    const kitRoot = join(dir, "kit");
    const stored = storedAttempts(root, kitRoot, false);
    attempts.push(...stored, ...stagedAttempts(root, kitRoot).filter((stage) => !stored.some(({ mpn }) => mpn === stage.mpn)));
  }
  return attempts;
}

function recordedReason(result: JsonObject | undefined): string | undefined {
  const refusal = record(result?.not_eligible);
  return text(refusal?.reason) ?? text(result?.not_eligible) ?? text(result?.first_failing_gate);
}

function storedAttempts(root: string, store: string, includeStore = true): Attempt[] {
  const dirs = directories(store);
  return (includeStore ? [store, ...dirs] : dirs).flatMap((kitDir) => {
    if (!localStat(join(kitDir, "base.json"))?.isFile()) return [];
    const base = baseMetadata(kitDir);
    const mpn = text(base?.mpn) ?? text(record(base?.spec)?.mpn) ?? basename(kitDir);
    // Historical stores use sibling _driver/<mpn>; never open the recorded original path.
    const driverRoot = join(kitDir === store ? store : dirname(kitDir), "_driver");
    const driverDir = localDir(driverRoot, pathLeaf(base?.driver_dir))
      ?? localDir(driverRoot, basename(kitDir)) ?? localDir(driverRoot, safeMpn(mpn));
    return [{ id: relative(root, kitDir).split(sep).join("/"), mpn, kitDir, driverDir }];
  });
}

export function discoverAttempts(corpusRoot: string): Attempt[] {
  const root = resolve(corpusRoot);
  const seed = join(root, "seed");
  const seedFleet = join(seed, "seed-fleet");
  const seeded = storedAttempts(root, join(seed, "kit"));
  const seedSummary = objectAt(seedFleet, "summary.json");
  const seedRows = Array.isArray(seedSummary?.rows) ? seedSummary.rows.map(record) : [];
  const recordedSeed = seedRows.flatMap((row) => {
    const mpn = text(row?.part);
    const status = text(row?.status);
    if (!mpn || !status || status === "pending" || seeded.some((attempt) => attempt.mpn === mpn)) return [];
    return [{ id: `seed/seed-fleet/summary/${safeMpn(mpn)}`, mpn, recordedReason: recordedReason(row) }];
  });
  const attempts = [
    ...fleetAttempts(root, join(root, "fleet")),
    ...[seedFleet, ...directories(seedFleet).filter((dir) => /(?:^|-)state$/.test(basename(dir)))].flatMap((dir) => fleetAttempts(root, dir)),
    ...storedAttempts(root, join(seedFleet, "control")),
    ...seeded,
    ...recordedSeed,
    ...storedAttempts(root, join(root, "proven-kit")),
    ...storedAttempts(root, join(root, "proven-kit", "kit"), false),
  ];
  // The key is the attempt directory, never the MPN. Aliases and reruns stay separate.
  return attempts.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

function rawRuns(dir: string | undefined, name: string): RawRun[] | undefined {
  const value = jsonAt(dir, name);
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`Expected an array in ${name}`);
  return value.map((row: unknown) => {
    const entry = record(row);
    if (!entry || typeof entry.pass !== "string" || typeof entry.run !== "number"
        || !Number.isSafeInteger(entry.run) || entry.run < 0 || !Object.hasOwn(entry, "structured")) {
      throw new Error(`Invalid raw run in ${name}`);
    }
    return { pass: entry.pass, run: entry.run, structured: entry.structured };
  });
}

function nestedObject(value: unknown, field: string): JsonObject | null | undefined {
  if (value === null || value === undefined) return value;
  const obj = record(value);
  if (!obj) throw new Error(`Invalid ${field} in base.json`);
  return obj;
}

function libraryFiles(base: JsonObject | undefined, driverDir: string | undefined): LibraryFile[] {
  const stored = Array.isArray(base?.files) ? base.files.map(record) : [];
  return REQUIRED_FILES.flatMap((path) => {
    const fromBase = stored.find((file) => file?.path === path && typeof file.content === "string"
      && Buffer.byteLength(file.content) <= TEXT_LIMIT && !binaryControl.test(file.content));
    const content = fromBase ? fromBase.content as string
      : driverDir && readText(join(driverDir, "library", path), TEXT_LIMIT, false);
    return content === undefined ? [] : [{ path, content }];
  });
}

function pageTextsAt(dir: string | undefined): string[] | undefined {
  const value = jsonAt(dir, "page-texts.json");
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every((page) => typeof page === "string")) {
    throw new Error("Expected text pages in page-texts.json");
  }
  return value;
}

export function readInputs(attempt: Attempt): ReplayInputs {
  const kitDir = attempt.kitDir && resolve(attempt.kitDir);
  const driverDir = attempt.driverDir && resolve(attempt.driverDir);
  const saved = objectAt(kitDir, "base.json");
  const spec = nestedObject(saved?.spec, "spec") ?? objectAt(driverDir, "spec.json");
  const savedSpec = spec as unknown as Spec | undefined;
  const savedCircuitFacts = (nestedObject(saved?.circuit_facts, "circuit_facts") ?? undefined) as unknown as CircuitFacts | undefined;
  const rawDriver = rawRuns(driverDir, "raw-runs.json");
  const rawCircuit = rawRuns(kitDir, "circuit-raw-runs.json");
  const extraction = rawDriver?.length && !spec ? objectAt(driverDir, "extraction.json") : undefined;
  const candidates = Array.isArray(extraction?.candidates) ? extraction.candidates.map(record) : [];
  const extractionSource = text(spec?.datasheet_url) ?? text(spec?.source_url)
    ?? text(candidates.find((candidate) => candidate?.used === true)?.url);
  const doc = record(saved?.document);
  const url = text(doc?.url);
  const document = url ? {
    url, title: text(doc?.title) ?? null,
    part_numbers: Array.isArray(doc?.part_numbers)
      ? doc.part_numbers.filter((mpn): mpn is string => typeof mpn === "string") : [],
  } : undefined;
  const files = libraryFiles(saved, driverDir);
  const pageTexts = pageTextsAt(kitDir) ?? pageTextsAt(driverDir);
  // Do not return request logs, costs, diagnostic excerpts, cached run output or original paths.
  return { savedSpec, rawDriver, rawCircuit, savedCircuitFacts, document, files, extractionSource, pageTexts };
}
