// The library's read model (server only): every part FirstAck knows, from
//   1. the kit store (out/kit/<mpn>/base.json and its last gate run, run/evidence.json),
//   2. the kits and run records committed to the repo (test fixtures of stored kits, hw/generated, driver results,
//      the fleet run),
//   3. the ledger (the viewer's own kit runs and their debit / reversal rows).
// Read only: nothing here runs a gate or writes to the store.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { getDb, type Db } from "../db";
import type { LibraryFile } from "../driver/generate";
import type { Decision } from "../driver/gate";
import type { Evidence as DriverEvidence } from "../driver/run";
import type { Spec } from "../driver/spec";
import { hasKeptDebit, RELEASE_NOTE } from "../kit/billing";
import { buildCircuit, describeStraps, selectedRow, toAto, toSvg } from "../kit/circuit";
import type { CircuitFacts } from "../kit/facts";
import type { AtoResult } from "../kit/gates";
import { readKitJob } from "../kit/job";
import { normaliseMpn, type GateStrength, type KitEvidence, type KitGate } from "../kit/kit";
import { KIT_RUN_CREDITS } from "../ledger";
import { flattenFacts, measuresOf } from "./facts";
import { listProposals } from "./proposals";
import type { LedgerRowView, Part, PartGate, PartMutationScore, PartPrice, PartRun, PartStatus, PartSummary } from "./types";

export const CHECK_RUN_CREDITS = 20;
const EUR_PER_CREDIT = 19 / 200;
export const PRICE: PartPrice = {
  kit: { credits: KIT_RUN_CREDITS, eur: KIT_RUN_CREDITS * EUR_PER_CREDIT },
  check: { credits: CHECK_RUN_CREDITS, eur: CHECK_RUN_CREDITS * EUR_PER_CREDIT },
};

/** The sentence we may say about a run. Never "emulated ESP32"; a pass is agreement in simulation, not a working board. */
export const SIMULATED =
  "Simulated bus, driver compiled for ESP32 (PlatformIO); the same source runs natively against a sensor model built from the same datasheet reading. A pass means firmware and wiring agree with the datasheet in simulation. Nothing ran on a real board.";

export interface Viewer {
  customerId?: string | null;
}

interface FleetRow {
  part: string;
  status: "proven" | "not_proven" | "not_eligible" | string;
  first_failing_gate: string | null;
  mutation_score?: { rejected: number; planted: number } | null;
  datasheet_revision?: string | null;
}

type RunEvidence = KitEvidence & { gate?: KitGate; partial?: boolean };
type DriverRecord = Pick<DriverEvidence, "proven" | "verdict" | "failed_step" | "reason" | "compiled" | "examples_passed" | "worked_examples" | "datasheet_url" | "datasheet_revision"> & { finished_at?: string };

type BaseFile = {
  mpn?: string;
  spec?: Spec | null;
  circuit_facts?: CircuitFacts | null;
  files?: LibraryFile[];
  driver_evidence?: DriverEvidence | null;
  ato_cache?: { text: string; result: AtoResult } | null;
  strength?: GateStrength | null;
};

/** Everything found about one part number before it is shaped into a Part. */
export interface Loaded {
  mpn: string;
  origins: string[];
  spec: Spec | null;
  circuit_facts: CircuitFacts | null;
  files: LibraryFile[];
  strength: GateStrength | null;
  /** Last gate run of the stored kit (kit store only). */
  run: RunEvidence | null;
  lastAttempt: RunEvidence | null;
  mutationRuns: RunEvidence[];
  driverBuild: DriverEvidence | null;
  atoCache: NonNullable<BaseFile["ato_cache"]> | null;
  driver_evidence: { evidence: DriverRecord; origin: string }[];
  fleet: FleetRow | null;
  maker: string | null;
  /** True when the spec, circuit facts and files come from the kit store (not the repo). */
  live: boolean;
}

export const kitRoot = () => (process.env.KIT_OUT_ROOT ? join(process.env.KIT_OUT_ROOT, "kit") : join(process.cwd(), "out", "kit"));
/** The checkout the repo's stored kits are read from. LIBRARY_REPO_ROOT= (empty) reads none. */
const repoRoot = () => process.env.LIBRARY_REPO_ROOT ?? process.cwd();

const json = <T>(path: string): T | null => {
  try {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : null;
  } catch {
    return null;
  }
};
const dirs = (path: string): string[] => {
  try {
    return readdirSync(path).filter((name) => !name.startsWith("_") && !name.startsWith(".") && statSync(join(path, name)).isDirectory()).sort();
  } catch {
    return [];
  }
};
function readFiles(dir: string, keep: (path: string) => boolean): LibraryFile[] {
  const files: LibraryFile[] = [];
  const walk = (at: string) => {
    for (const name of readdirSync(at).sort()) {
      const path = join(at, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (keep(relative(dir, path))) files.push({ path: relative(dir, path), content: readFileSync(path, "utf8") });
    }
  };
  try {
    walk(dir);
  } catch {
    // an unreadable directory has no files
  }
  return files;
}

function reportOf(at: string, spec: Spec | null): DriverRecord | null {
  const evidence = json<DriverEvidence>(join(at, "evidence.json"));
  if (evidence) return evidence;
  type Round = { compiled: boolean; examples_passed: number; examples_total: number };
  const result = json<{ decision?: Decision; rounds?: Round[] }>(join(at, "provenance", "result.json"));
  if (!result?.decision) return null;
  const round = result.rounds?.at(-1);
  return {
    ...result.decision, compiled: round?.compiled === true, examples_passed: round?.examples_passed ?? 0, worked_examples: round?.examples_total ?? 0,
    datasheet_url: spec?.datasheet_url ?? null, datasheet_revision: spec?.datasheet_revision ?? null,
  };
}

const MAKERS: Record<string, string> = { TI: "Texas Instruments", ST: "STMicroelectronics" };

function loadAll(): Map<string, Loaded> {
  const parts = new Map<string, Loaded>();
  const entry = (raw: string): Loaded => {
    const mpn = normaliseMpn(raw);
    let found = parts.get(mpn);
    if (!found) parts.set(mpn, (found = { mpn, origins: [], spec: null, circuit_facts: null, files: [], strength: null, run: null, lastAttempt: null, mutationRuns: [], driverBuild: null, atoCache: null, driver_evidence: [], fleet: null, maker: null, live: false }));
    return found;
  };
  /** Keep a single source's kit together. A more complete kit may replace a partial record, but never mix their files and facts. */
  const takeKit = (part: Loaded, origin: string, kit: BaseFile) => {
    part.origins.push(origin);
    const priority = (spec: Spec | null | undefined, files?: LibraryFile[]) => spec ? (files?.length ? 3 : 2) : files?.length ? 1 : 0;
    if (part.live || priority(kit.spec, kit.files) <= priority(part.spec, part.files)) return false;
    part.spec = kit.spec ?? null;
    part.circuit_facts = kit.circuit_facts ?? null;
    part.files = kit.files ?? [];
    part.strength = kit.strength ?? null;
    part.driverBuild = kit.driver_evidence ?? null;
    part.atoCache = kit.ato_cache ?? null;
    return true;
  };

  // 1. The kit store.
  const store = kitRoot();
  // Runs that stored no kit leave their evidence beside the store (`<store>-attempts/<part>`, kit.ts attemptDir).
  const attempts = `${store}-attempts`;
  for (const name of [...new Set([...dirs(store), ...dirs(attempts)])]) {
    const at = join(store, name);
    const base = json<BaseFile>(join(at, "base.json"));
    const run = json<RunEvidence>(join(at, "run", "evidence.json"));
    const lastAttempt = json<RunEvidence>(join(attempts, name, "evidence.json")) ?? json<RunEvidence>(join(at, "last-attempt", "evidence.json"));
    const mutationRuns = dirs(join(at, "mutations")).flatMap((mutation) => {
      const record = json<RunEvidence>(join(at, "mutations", mutation, "evidence.json"));
      return record ? [record] : [];
    });
    if (!(base?.spec || base?.files?.length || run || lastAttempt || mutationRuns.length)) continue;
    const part = entry(base?.mpn ?? name);
    if (base) part.live = takeKit(part, "kit store", base);
    else part.origins.push("kit store (run record only)");
    part.run = run;
    part.lastAttempt = lastAttempt;
    part.mutationRuns = mutationRuns;
    if (base?.driver_evidence) part.driver_evidence.push({ evidence: base.driver_evidence, origin: "kit store (driver gate when the kit was generated)" });
  }

  // 2. The repo.
  const repo = repoRoot();
  if (repo) {
    for (const fixtures of ["test/fixtures/orderkey/kit", "test/fixtures/check/kit"]) {
      for (const name of dirs(join(repo, fixtures))) {
        const base = json<BaseFile>(join(repo, fixtures, name, "base.json"));
        if (!base) continue;
        const part = entry(base.mpn ?? name);
        takeKit(part, `repo: ${fixtures}/${name}/base.json`, base);
        if (base.driver_evidence && !part.driver_evidence.length) part.driver_evidence.push({ evidence: base.driver_evidence, origin: `${fixtures}/${name}/base.json` });
      }
    }
    for (const name of dirs(join(repo, "docs/driver-results/run1"))) {
      const at = join(repo, "docs/driver-results/run1", name);
      const spec = json<Spec>(join(at, "spec.json"));
      const evidence = json<DriverEvidence>(join(at, "evidence.json"));
      if (!spec && !evidence) continue;
      const part = entry(name);
      takeKit(part, `repo: docs/driver-results/run1/${name}`, { spec });
      if (evidence) part.driver_evidence.push({ evidence, origin: `docs/driver-results/run1/${name}/evidence.json` });
    }
    for (const name of dirs(join(repo, "hw/generated"))) {
      const at = join(repo, "hw/generated", name);
      const files = readFiles(at, (path) => /^(src\/)?DeviceX\.(h|cpp)$|^examples\/Basic\/Basic\.ino$|^README\.md$/.test(path)).map((file) => ({ ...file, path: file.path.replace(/^src\//, "") }));
      const spec = json<Spec>(join(at, "provenance", "spec.json"));
      const evidence = reportOf(at, spec);
      if (!files.length && !evidence && !spec) continue;
      const part = entry(name);
      takeKit(part, `repo: hw/generated/${name}`, { spec, files });
      if (evidence) part.driver_evidence.push({ evidence, origin: `hw/generated/${name}` });
    }
    const fleet = json<{ rows?: FleetRow[] }>(join(repo, "docs/fleet/results.json"));
    for (const row of fleet?.rows ?? []) {
      if (typeof row?.part !== "string") continue;
      const part = entry(row.part);
      part.fleet = row;
      part.origins.push("run record: docs/fleet/results.json");
    }
    try {
      for (const line of readFileSync(join(repo, "docs/fleet/parts.txt"), "utf8").split("\n")) {
        const match = /^(\S+)\s+#\s*[^|]*\|\s*([^|]+?)\s*(\||$)/.exec(line);
        const part = match ? parts.get(normaliseMpn(match[1])) : undefined;
        if (part && match) part.maker = MAKERS[match[2]] ?? match[2];
      }
    } catch {
      // no cohort file: makers come from the readings
    }
  }
  return parts;
}

const hexOf = (value: number) => `0x${value.toString(16).toUpperCase().padStart(2, "0")}`;
const GATE_NAME = { compile: "compile", checks: "checks", firstContact: "first contact", examples: "examples" } as const;
const FLEET_GATE: Record<string, string> = { checks: "circuit checks", examples: "datasheet examples", firstContact: "first contact", compile: "compile" };

function statusOf(part: Loaded): { status: PartStatus; reason: string } {
  if (part.run) return part.run.proven ? { status: "proven", reason: part.run.verdict } : { status: "not proven", reason: part.run.verdict };
  if (part.lastAttempt) return { status: "not proven", reason: part.lastAttempt.verdict };
  if (part.fleet) {
    if (part.fleet.status === "proven") return { status: "proven", reason: "Proven in the fleet run of 2026-12-03: firmware and wiring agree with the datasheet in simulation." };
    if (part.fleet.status === "not_eligible") return { status: "cannot judge", reason: "No reproducible worked numeric or CRC example was found in the datasheet, so there is nothing to run the driver against. Refused before a debit." };
    return { status: "not proven", reason: `Not proven in the fleet run of 2026-12-03: first failing gate: ${FLEET_GATE[part.fleet.first_failing_gate ?? ""] ?? part.fleet.first_failing_gate ?? "not recorded"}.` };
  }
  const driver = part.driver_evidence[0]?.evidence;
  if (driver) {
    if (driver.proven) return { status: "not run", reason: "The driver passed its own gate against the sensor model; the kit gate (generated circuit, first contact) has no recorded run for this part." };
    if (driver.failed_step === "examples" && /worked example/.test(driver.reason)) return { status: "cannot judge", reason: driver.reason };
    return { status: "not proven", reason: driver.reason };
  }
  return { status: "not run", reason: "A kit is stored; no gate run is recorded for it." };
}

const traceOf = (gate?: KitGate) => (gate?.firstContact?.transactions ?? []).map((t) => ({ direction: t.direction, address: hexOf(t.address), ack: t.ack, bytes: t.bytes }));

function gateOf(part: Loaded): PartGate | null {
  const run = part.run ?? part.lastAttempt;
  if (run) {
    const gate = run.gate;
    return {
      proven: run.proven, verdict: run.verdict, date: run.date ?? null, origin: run.partial ? "last incomplete kit attempt" : "last gate run of the stored kit",
      parts: gate ? (Object.keys(GATE_NAME) as (keyof typeof GATE_NAME)[]).filter((name) => gate[name]).map((name) => ({ name: GATE_NAME[name], pass: gate[name].pass, reason: gate[name].reason })) : [],
      address: run.address ?? null,
      examples: gate?.examples ? { passed: gate.examples.passed, total: gate.examples.total } : null,
      trace: traceOf(gate),
      simulated: SIMULATED,
    };
  }
  if (part.fleet) {
    const { status, reason } = statusOf(part);
    return { proven: status === "proven", verdict: reason, date: "2026-12-03", origin: "fleet run recorded in docs/fleet/results.json (verdict only; its evidence files are not in the repo)", parts: [], address: null, examples: null, trace: [], simulated: SIMULATED };
  }
  const driver = part.driver_evidence[0];
  if (driver) {
    const e = driver.evidence;
    return {
      proven: false, verdict: `Driver gate only (no circuit): ${e.verdict}`, date: e.finished_at ?? null, origin: `driver gate without a circuit, ${driver.origin}`,
      parts: [
        { name: "compile", pass: e.compiled === true, reason: e.compiled ? "the driver and its example sketch build for esp32dev (PlatformIO)" : "the driver did not compile for esp32dev" },
        { name: "examples", pass: e.proven === true, reason: e.reason },
      ],
      address: null, examples: { passed: e.examples_passed ?? 0, total: e.worked_examples ?? 0 }, trace: [], simulated: SIMULATED,
    };
  }
  return null;
}

function mutationOf(part: Loaded): PartMutationScore | null {
  const score = part.live ? part.strength?.mutation_score : null;
  if (score) return { rejected: score.rejected, planted: score.planted, survivors: score.survivors ?? [], origin: "measured when the stored kit was generated" };
  const fleet = part.fleet?.mutation_score;
  return fleet ? { rejected: fleet.rejected, planted: fleet.planted, survivors: [], origin: "fleet run recorded in docs/fleet/results.json" } : null;
}

function circuitOf(part: Loaded) {
  if (!part.spec || !part.circuit_facts) return null;
  try {
    const circuit = buildCircuit(part.spec, part.circuit_facts);
    const row = selectedRow(circuit);
    return { circuit, svg: toSvg(circuit, "draft circuit from the datasheet"), straps: describeStraps(circuit), address: row ? hexOf(row.address) : null };
  } catch {
    return null;
  }
}

interface HistoryRow extends LedgerRowView {
  id: string;
  created: string;
  status: string;
  mutate: string | null;
  cause: string | null;
}

/** Limit whole runs after selecting this customer and part; a reversal is never split from its debit. */
function customerRows(db: Db, customerId: string, mpn: string): HistoryRow[] {
  const metadata = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'ledger_metadata' AND type = 'table'").get();
  return db.prepare(`WITH recent AS (
    SELECT id, status, created_at, json_extract(input_json, '$.mutate') AS mutate
    FROM items WHERE customer_id = ? AND kind = 'kit' AND json_extract(input_json, '$.mpn') = ?
    ORDER BY created_at DESC, rowid DESC LIMIT 100
  ) SELECT i.id, i.status, i.mutate, i.created_at AS created, l.kind, l.amount, l.creem_tx_id, l.created_at AS at,
    ${metadata ? "m.cause" : "NULL"} AS cause
    FROM recent i JOIN ledger l ON l.item_id = i.id AND l.customer_id = ? AND l.kind IN ('debit','reverse')
    ${metadata ? "LEFT JOIN ledger_metadata m ON m.ledger_id = l.id" : ""}
    ORDER BY i.created_at DESC, l.kind ASC`).all(customerId, mpn, customerId) as HistoryRow[];
}

function customerRuns(mpn: string, viewer: Viewer): PartRun[] {
  if (!viewer.customerId) return [];
  const byItem = new Map<string, HistoryRow[]>();
  for (const row of safely(() => customerRows(getDb(), viewer.customerId!, mpn), [])) {
    const group = byItem.get(row.id);
    if (group) group.push(row);
    else byItem.set(row.id, [row]);
  }
  return [...byItem.entries()].map(([id, group]): PartRun => {
    const debit = group.find((row) => row.kind === "debit");
    const reverse = group.find((row) => row.kind === "reverse");
    const item = group[0];
    const job = safely(() => readKitJob(id), null);
    const broke = item.mutate ? ` (break: ${item.mutate})` : "";
    const outcome: PartRun["outcome"] = reverse ? (job?.status === "error" ? "error" : "not proven") : item.status === "running" ? "running" : item.status === "done" && debit ? "proven" : "not proven";
    const amount = debit?.amount ?? KIT_RUN_CREDITS;
    const ledger: LedgerRowView[] = group.map(({ kind, amount, creem_tx_id, at }) => ({ kind, amount, creem_tx_id, at }));
    return {
      id, at: debit?.at ?? item.created, kind: "kit", outcome,
      detail: `${(job?.verdict ?? job?.error ?? (outcome === "running" ? "run in progress" : outcome)).slice(0, 300)}${broke}`,
      credit_line: reverse ? `reversed: ${reverse.cause ?? "not proven"}` : outcome === "running" ? `debited ${amount}, run in progress` : outcome === "proven" ? `charged ${amount} on pass` : "not proven; no reversal recorded",
      ledger,
    };
  });
}

function runsOf(part: Loaded, viewer: Viewer): PartRun[] {
  const runs = customerRuns(part.mpn, viewer);
  if (part.run && !runs.some((run) => !/\(break: /.test(run.detail)))
    runs.push({ id: "stored-run", at: part.run.date ?? null, kind: "kit", outcome: part.run.proven ? "proven" : "not proven", detail: part.run.verdict.slice(0, 300), credit_line: "no ledger row of yours: run by the operator or another customer", ledger: [] });
  if (part.lastAttempt)
    runs.push({ id: "last-attempt", at: part.lastAttempt.date ?? null, kind: "kit", outcome: "not proven", detail: part.lastAttempt.verdict.slice(0, 300), credit_line: "no matching ledger row shown", ledger: [] });
  for (const [index, run] of part.mutationRuns.entries()) {
    if (runs.some((row) => row.detail.endsWith(`(break: ${run.mutate})`))) continue;
    runs.push({ id: `stored-break-${index}`, at: run.date ?? null, kind: "kit", outcome: run.proven ? "proven" : "not proven", detail: `${run.verdict.slice(0, 300)} (break: ${run.mutate})`, credit_line: "no ledger row of yours: run by the operator or another customer", ledger: [] });
  }
  if (part.fleet)
    runs.push({ id: "fleet-2026-12-03", at: "2026-12-03", kind: "fleet", outcome: part.fleet.status === "proven" ? "proven" : part.fleet.status === "not_eligible" ? "cannot judge" : "not proven", detail: statusOf({ ...part, run: null }).reason, credit_line: "not charged: batch run without a customer", ledger: [] });
  part.driver_evidence.forEach((driver, index) =>
    runs.push({ id: `driver-${index}`, at: driver.evidence.finished_at ?? null, kind: "driver", outcome: driver.evidence.proven ? "proven" : "not proven", detail: `driver gate only (no circuit): ${driver.evidence.reason}`.slice(0, 300), credit_line: "not charged: batch run without a customer", ledger: [] }));
  return runs.sort((a, b) => (b.at ?? "").localeCompare(a.at ?? ""));
}

function summarise(part: Loaded, runs: number): PartSummary & { circuit: ReturnType<typeof circuitOf> } {
  const { status, reason } = statusOf(part);
  const driver = part.driver_evidence[0]?.evidence;
  const circuit = circuitOf(part);
  const mutation = mutationOf(part);
  return {
    mpn: part.mpn,
    maker: part.spec?.manufacturer ?? part.maker,
    ...measuresOf(part.spec),
    status, status_reason: reason,
    addresses: (part.spec?.i2c_addresses ?? []).map(hexOf),
    address: circuit?.address ? `${circuit.address}${circuit.straps ? ` (${circuit.straps})` : ""}` : null,
    has_kit: !!part.spec || part.files.length > 0,
    price: PRICE,
    datasheet: {
      url: part.spec?.datasheet_url ?? part.run?.datasheet_url ?? driver?.datasheet_url ?? null,
      revision: part.spec?.datasheet_revision ?? driver?.datasheet_revision ?? part.fleet?.datasheet_revision ?? null,
      fetched_at: part.spec?.fetched_at ?? null,
    },
    mutation_score: mutation ? { rejected: mutation.rejected, planted: mutation.planted } : null,
    runs,
    circuit,
  };
}

/** The catalogue: one row per part, proven first, then by part number. */
export function listParts(viewer: Viewer = {}): PartSummary[] {
  const order: PartStatus[] = ["proven", "not proven", "not run", "cannot judge"];
  return [...loadAll().values()]
    .map((part) => {
      const summary: PartSummary & { circuit?: unknown } = summarise(part, runsOf(part, viewer).length);
      delete summary.circuit;
      return summary as PartSummary;
    })
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status) || a.mpn.localeCompare(b.mpn));
}

/** What the store holds for one part, for the download and the sandboxed re-check. null: unknown part. */
export function loadPart(mpn: string): Loaded | null {
  return loadAll().get(normaliseMpn(mpn)) ?? null;
}

/** One part's sheet as FirstAck knows it. null: the part is not in the library. */
export function getPart(rawMpn: string, viewer: Viewer = {}): Part | null {
  const part = loadPart(rawMpn);
  if (!part) return null;
  const history = runsOf(part, viewer);
  const { circuit, ...summary } = summarise(part, history.length);
  const gate = gateOf(part);
  const examples = part.run?.gate?.examples;
  const facts = flattenFacts(part.spec, part.circuit_facts, examples ? { examples_passed: examples.pass, passed: examples.passed, total: examples.total, results: examples.results } : null);
  const released = !!viewer.customerId && part.files.length > 0 && safely(() => hasKeptDebit(viewer.customerId!, part.mpn), false);
  const slug = encodeURIComponent(part.mpn);
  const priorPass = gate?.proven && gate.trace.length ? gate.trace : history.flatMap((run) => {
    if (!viewer.customerId || run.kind !== "kit" || run.outcome !== "proven" || !run.ledger.length) return [];
    const job = safely(() => readKitJob(run.id), null);
    return job?.proven && !job.mutate ? [traceOf(job.result?.gate)] : [];
  }).find((trace) => trace.length) ?? [];
  return {
    ...summary,
    origins: part.origins,
    facts,
    facts_count: { agreed: facts.filter((fact) => fact.agreed !== "disputed").length, disputed: facts.filter((fact) => fact.agreed === "disputed").length },
    driver: {
      files: part.files.map((file) => ({ path: file.path, bytes: Buffer.byteLength(file.content) })),
      released,
      note: !part.files.length ? "No driver files are stored for this part." : released ? "Released to you: you have a proven, charged run of this part." : RELEASE_NOTE,
    },
    circuit: circuit ? { svg: circuit.svg, straps: circuit.straps, has_source: true } : null,
    gate,
    last_pass_trace: priorPass,
    mutation: mutationOf(part),
    run_history: history,
    proposals: listProposals(part.mpn),
    links: { download: `/api/v1/parts/${slug}/download`, check: "/workstation?panel=order", api: `/api/v1/parts/${slug}` },
  };
}

function safely<T>(work: () => T, fallback: T): T {
  try {
    return work();
  } catch {
    return fallback;
  }
}

/** The files of the download: the driver library, the circuit as atopile text and as a drawing, and the facts. */
export function downloadFiles(part: Loaded): LibraryFile[] {
  const files = part.files.map((file) => ({ path: `driver/${file.path}`, content: file.content }));
  const circuit = circuitOf(part);
  if (circuit) {
    files.push({ path: "circuit/circuit.ato", content: toAto(circuit.circuit) });
    files.push({ path: "circuit/circuit.svg", content: circuit.svg });
    files.push({ path: "circuit/circuit.json", content: JSON.stringify(circuit.circuit, null, 1) });
  }
  files.push({ path: "facts.json", content: JSON.stringify(flattenFacts(part.spec, part.circuit_facts), null, 1) });
  files.push({ path: "README-CIRCUIT-ENGINE.txt", content: `${part.mpn}: kit files from CIRCUIT ENGINE.\n${SIMULATED}\nCircuit: draft; never "safe to fabricate".\n` });
  return files;
}
