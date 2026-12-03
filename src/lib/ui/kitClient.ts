// The one file that knows the wire format of the kit API. The screen only sees KitClient / KitRun (kitTypes.ts).
// Contract followed (task #238, branch hack/arctic/aapo-kit):
//   POST /api/v1/kit {mpn, mutate?} -> 202 {job: {id}} (402 -> payment_required with checkout_url, docs/api.md)
//   GET  /api/v1/kit?mpn=           -> {kit}           (the stored kit: facts, drawing, driver; runs nothing)
//   GET  /api/v1/kit/:id            -> {job: {status, progress[], proven, verdict, error, result}, ledger?: {debit_tx,
//                                      reversed}}; `result` is the
//                                      kit builder's KitRun (docs/notes/kit-gate.md): gate.*.{pass, reason},
//                                      gate.firstContact.{transactions, bus}, circuit, svg, ato, facts, evidence
//   GET  /api/v1/balance, GET /api/v1/ledger           (header x-api-key)
// normalizeRun() reads that job shape and also the flat shape of the first screen pass (the mock and older
// drafts); it accepts missing fields, so a small change in the API is absorbed here.
import type { KitProvenance } from "../kit/provenance";
import { GATES, type CircuitModel, type FactState, type GateKey, type GateState, type GateStep, type KitClient, type KitFact, type KitRun, type KitSource, type LedgerRow, type Mutation, type PartHistory, type PaymentRequired, type ProofLevel, type StartResult, type StatusLine, type TraceLine } from "./kitTypes";
import { createMockClient } from "./mockKit";
import replayFixture from "./replayFixture.json";
import { createReplayClient, type ReplayFixture } from "./replayKit";

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : null);
const str = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value : typeof value === "number" ? String(value) : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function provenanceOf(value: unknown): KitProvenance | undefined {
  const raw = obj(value);
  const g = obj(raw?.generator);
  const r = obj(raw?.reader);
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  const n = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
  const provider = text(g?.provider);
  const model = text(g?.model);
  const seconds = n(g?.seconds);
  const readerSeconds = n(r?.seconds);
  const source_url = text(r?.source_url);
  const models = list(r?.models).filter((value): value is string => typeof value === "string" && !!value.trim());
  const generator = provider && model && seconds !== undefined
    ? { provider, model, seconds, tokens: n(g?.tokens), tokens_in: n(g?.tokens_in), tokens_out: n(g?.tokens_out) }
    : undefined;
  const reader: KitProvenance["reader"] = r?.provider === "Verda" && r.mode === "recorded" && r.href === "/reader" && source_url && readerSeconds !== undefined && models.length
    ? { provider: "Verda", mode: "recorded", href: "/reader", source_url, models, seconds: readerSeconds, tokens: n(r.tokens) }
    : undefined;
  return generator || reader ? { generator, reader } : undefined;
}

const GATE_ALIASES: Record<GateKey, string[]> = {
  compile: ["compile", "compiles"],
  checks: ["checks", "circuit", "circuit_checks"],
  firstContact: ["firstContact", "first_contact", "contact"],
  examples: ["examples", "datasheet_examples"],
};

function gateStep(raw: unknown): GateStep {
  const step = obj(raw);
  if (!step) return { state: "pending", detail: "" };
  const s = typeof step.pass === "boolean" ? (step.pass ? "pass" : "fail") : String(step.state ?? step.status ?? "pending").toLowerCase();
  const state: GateState = s === "pass" || s === "passed" || s === "ok" ? "pass" : s === "fail" || s === "failed" ? "fail" : "pending";
  return { state, detail: str(step.detail) ?? str(step.reason) ?? "" };
}

const pageOf = (url: string | null, raw: Json): number | null => {
  const given = num(raw.page);
  if (given !== null) return given;
  const match = url?.match(/[#&?]page=(\d+)/);
  return match ? Number(match[1]) : null;
};

function fact(raw: unknown): KitFact | null {
  const f = obj(raw);
  if (!f) return null;
  const name = str(f.name) ?? str(f.key);
  if (!name) return null;
  const url = str(f.source_url) ?? str(f.url);
  const value = typeof f.value === "string" || typeof f.value === "number" ? String(f.value) : f.value == null ? "unknown" : JSON.stringify(f.value);
  const state: FactState = String(f.state ?? "agreed").toLowerCase() === "disputed" ? "disputed" : "agreed";
  return { name, value, source_url: url, page: pageOf(url, f), state };
}

/** Lifecycle only. Price and stock are not read: this screen does not show them. */
function statusLine(raw: unknown): StatusLine | null {
  const s = obj(raw);
  if (!s) return null;
  return { lifecycle: str(s.lifecycle), as_of: str(s.as_of) ?? str(s.fetched_at), text: str(s.text) };
}

const generatedLine = (generatedAt: string | null): StatusLine | null => (generatedAt ? { lifecycle: null, as_of: generatedAt, text: null } : null);

/** The stored kit's own numbers: fact counts of both readings, when it was read and built. Nothing is estimated. */
function sourceOf(kit: Json): KitSource | null {
  const spec = obj(obj(kit.facts)?.driver);
  const circuit = obj(obj(kit.facts)?.circuit);
  if (!spec && !circuit) return null;
  const counts = [obj(spec?.facts), circuit].filter((c): c is Json => !!c);
  const sum = (key: string) => (counts.some((c) => num(c[key]) !== null || Array.isArray(c[key])) ? counts.reduce((a, c) => a + (num(c[key]) ?? list(c[key]).length), 0) : null);
  const examples = obj(kit.examples);
  return {
    agreed: sum("agreed"),
    disputed: sum("disputed"),
    read_at: str(spec?.fetched_at) ?? str(circuit?.fetched_at),
    url: str(spec?.datasheet_url) ?? str(spec?.source_url) ?? str(circuit?.source_url),
    revision: str(spec?.datasheet_revision),
    built_at: str(kit.built_at),
    verdict: str(kit.driver_verdict),
    examples: examples && num(examples.passed) !== null && num(examples.total) !== null ? { passed: num(examples.passed)!, total: num(examples.total)! } : null,
    watched: kit.watched === true,
  };
}
const driverFiles = (raw: unknown) => list(obj(raw)?.files).map(obj).filter((f): f is Json => !!f && typeof f.path === "string").map((f) => ({ path: String(f.path), content: typeof f.content === "string" ? f.content : "" }));

const reading = (raw: unknown): string | null => {
  if (raw == null) return null;
  if (typeof raw === "string" || typeof raw === "number") return String(raw);
  const r = obj(raw);
  if (!r) return null;
  const value = str(r.value) ?? str(r.text);
  if (value) return `${value}${str(r.unit) ? ` ${str(r.unit)}` : ""}`;
  return Object.entries(r).map(([key, v]) => `${key} ${typeof v === "object" ? JSON.stringify(v) : String(v)}`).join(" · ");
};

const hex = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;
const hexBytes = (raw: unknown) => (str(raw) ?? "").trim().split(/[\s,]+/).filter(Boolean).map((b) => b.replace(/^0x/i, "").toUpperCase().padStart(2, "0")).join(" ");

interface Example {
  raw: string;
  value: string;
}
/** The datasheet's worked examples of the API's `facts.driver` (raw hex -> expected value). */
function examplesOf(spec: Json | null): Example[] {
  return list(spec?.worked_examples).map(obj).filter((e): e is Json => !!e && !!str(e.raw_hex) && num(e.expected_value) !== null).map((e) => ({ raw: str(e.raw_hex)!.replace(/^0x/i, "").toUpperCase(), value: `${num(e.expected_value)} ${str(e.unit) ?? ""}`.trim() }));
}

/** {"key":"reg:0x06:reset","seen":[...]} -> "reg 0x06 reset: the two readings differ" */
const disputedKey = (raw: unknown): string | null => (str(obj(raw)?.key) ? `${str(obj(raw)?.key)!.replace(/:/g, " ")}: the two readings differ` : null);

/** `transactions` of the first-contact gate ({direction, address, ack, bytes}) or of the mock ({dir, ...}). */
function traceOf(raw: unknown, examples: Example[]): TraceLine[] {
  return list(raw).map(obj).filter((t): t is Json => !!t).map((t) => {
    const dir = String(t.direction ?? t.dir).toUpperCase().startsWith("R") ? "R" : "W";
    const bytes = hexBytes(t.bytes);
    const joined = bytes.replace(/ /g, "");
    const example = dir === "R" && t.ack === true ? examples.find((e) => e.raw === joined || e.raw.padStart(joined.length, "0") === joined) : undefined;
    return { dir, address: num(t.address) ?? 0, ack: t.ack === true, bytes, note: str(t.note) ?? (example ? `datasheet: ${example.value}` : null) } satisfies TraceLine;
  });
}

function proofLevel(raw: unknown, simulated: string | null, ran: boolean): ProofLevel | null {
  const given = String(raw ?? "").toLowerCase().replace(/_/g, "-");
  if (given === "host-model" || given === "host") return "host-model";
  if (given === "compiled-only") return "compiled-only";
  // A trace confirms the native simulation ran; the method description alone is not a receipt for a run.
  if (simulated && ran && /on the host|runs natively|native run/i.test(simulated)) return "host-model";
  if (simulated && /on the host/i.test(simulated)) return "compiled-only"; // legacy response
  return null;
}

/** The API's circuit JSON -> what the drawing needs. null when the essentials are missing. */
export function circuitModel(raw: unknown, bus: Json | null): CircuitModel | null {
  const c = obj(raw);
  const mcu = obj(c?.mcu);
  const pins = list(obj(c?.part)?.pins).map(obj).filter((p): p is Json => !!p && !!str(p.name));
  const sda = obj(mcu?.sda);
  const scl = obj(mcu?.scl);
  const rail = obj(mcu?.rail);
  if (!c || !mcu || !pins.length || !sda || !scl || !rail) return null;
  const table = list(obj(c.datasheet)?.address_table).map(obj).filter((r): r is Json => !!r);
  const straps = list(c.straps).map(obj).filter((s): s is Json => !!s && !!str(s.pin)).map((s) => ({ pin: str(s.pin)!, level: str(s.level) ?? "" }));
  const levelsOf = (row: Json): Record<string, string> => Object.fromEntries(Object.entries(obj(row.straps) ?? {}).map(([pin, level]) => [pin, String(level)]));
  const wired = table.find((row) => {
    const levels = levelsOf(row);
    return straps.length > 0 && straps.every((s) => levels[s.pin] === s.level);
  });
  const firmwareAddress = num(obj(bus?.firmware)?.address);
  const wanted = firmwareAddress !== null ? table.find((row) => num(row.address) === firmwareAddress) : undefined;
  return {
    mpn: str(c.mpn) ?? "",
    pins: pins.map((p) => ({ number: str(p.number) ?? "", name: str(p.name)!, role: str(p.role) ?? "other", net: p.no_connect === true ? null : str(p.net) })),
    passives: list(c.passives).map(obj).filter((p): p is Json => !!p && (p.purpose === "pullup" || p.purpose === "decoupling")).map((p) => ({ ref: str(p.ref) ?? "", purpose: p.purpose as "pullup" | "decoupling", value: num(p.value) ?? 0, a: str(p.a) ?? "", b: str(p.b) ?? "" })),
    rail: { net: str(rail.net) ?? "3V3", voltage: num(rail.voltage) ?? 3.3 },
    ground: str(mcu.ground_net) ?? "GND",
    sda: { gpio: num(sda.gpio) ?? 21, net: str(sda.net) ?? "SDA" },
    scl: { gpio: num(scl.gpio) ?? 22, net: str(scl.net) ?? "SCL" },
    straps,
    address: num(bus?.strap_address) ?? num(wired?.address),
    firmware: firmwareAddress !== null ? { address: firmwareAddress, straps: wanted ? levelsOf(wanted) : null } : null,
  };
}

/** The API's `facts` ({driver: spec, circuit: circuit facts}) as cards. Our own reading, each linked to the page read. */
function factsOf(raw: unknown, selected: number | null = null): KitFact[] {
  if (Array.isArray(raw)) return raw.map(fact).filter((f): f is KitFact => f !== null);
  const spec = obj(obj(raw)?.driver);
  const circuit = obj(obj(raw)?.circuit);
  const url = str(spec?.datasheet_url) ?? str(spec?.source_url) ?? str(circuit?.source_url);
  const out: KitFact[] = [];
  const add = (name: string, value: string | null, state: FactState = "agreed", source = url) => {
    if (value) out.push({ name, value, source_url: source, page: null, state });
  };
  if (spec) {
    add("Datasheet", [str(spec.manufacturer), str(spec.datasheet_revision)].filter(Boolean).join(" · ") || null);
    const addresses = list(spec.i2c_addresses).map(num).filter((a): a is number => a !== null);
    // The address this circuit uses comes first; the part's other addresses follow as a count.
    const others = addresses.filter((a) => a !== selected);
    const addressText = selected !== null && addresses.includes(selected)
      ? `address ${hex(selected)} (selected)${others.length ? ` · ${others.length} other${others.length > 1 ? "s" : ""} by strap` : ""}`
      : addresses.length ? `address ${addresses.map(hex).join(", ")}` : null;
    add("Bus", [str(spec.bus), addressText].filter(Boolean).join(" · ") || null);
    const registers = list(spec.registers).map(obj).filter((r): r is Json => !!r && !!str(r.name));
    add("Registers", registers.slice(0, 3).map((r) => `${str(r.name)} ${num(r.address) !== null ? hex(num(r.address)!) : ""}`.trim()).join(" · ") + (registers.length > 3 ? ` · +${registers.length - 3}` : "") || null);
    const timings = Object.entries(obj(spec.timings) ?? {}).filter(([, v]) => num(v) !== null);
    add("Timing", timings.map(([key, v]) => `${key.replace(/_ms$/, "").replace(/_/g, " ")} ${num(v)} ms`).join(" · ") || null);
    for (const m of list(spec.measurements).map(obj).filter((m): m is Json => !!m).slice(0, 2)) {
      const k = obj(m.conversion);
      const scale = num(k?.scale_numerator) !== null ? num(k?.scale_numerator)! / (num(k?.scale_denominator) || 1) : null;
      if (scale !== null) add("Formula", `${str(m.quantity) ?? "value"} = raw${m.signed === true ? " (signed)" : ""} × ${scale}${num(k?.offset) ? ` + ${num(k?.offset)}` : ""} ${str(m.unit) ?? ""}`.trim());
    }
    const examples = list(spec.worked_examples).length;
    if (examples) add("Worked examples", `${examples} in the datasheet; the run must reproduce them`);
    for (const d of list(spec.disputed)) add("Disputed", typeof d === "string" ? d : (str(obj(d)?.name) ?? disputedKey(d) ?? str(obj(d)?.path) ?? JSON.stringify(d)), "disputed");
  }
  if (circuit) {
    const source = str(circuit.source_url) ?? url;
    const cap = obj(list(circuit.decoupling)[0]);
    const supply = obj(spec?.supply);
    const parts = [
      supply && num(supply.min_v) !== null && num(supply.max_v) !== null ? `${num(supply.min_v)} V to ${num(supply.max_v)} V` : null,
      circuit.pullups_required === true ? `pull-ups${num(circuit.pullup_ohm) !== null ? ` ${num(circuit.pullup_ohm)! / 1000} kΩ` : ""}` : null,
      cap && num(cap.farad) !== null ? `${Math.round(num(cap.farad)! * 1e9)} nF at ${str(cap.pin) ?? "the supply pin"}` : null,
    ].filter(Boolean);
    add("Supply and passives", parts.join(" · ") || null, "agreed", source);
    // Only rows that name a strap: a part whose address is set by its variant has no pins to show here.
    const all = list(circuit.address_table).map(obj).filter((r): r is Json => !!r && num(r.address) !== null && Object.keys(obj(r.straps) ?? {}).length > 0);
    // The selected mapping first: the strap row the run turns on, not the table's first rows.
    const rows = [...all.filter((r) => num(r.address) === selected), ...all.filter((r) => num(r.address) !== selected)];
    add("Address pins", rows.slice(0, 2).map((r) => `${Object.entries(obj(r.straps) ?? {}).map(([pin, level]) => `${pin} = ${String(level) === "SUPPLY" ? "V+" : String(level)}`).join(", ")} → ${hex(num(r.address)!)}`).join(" · ") + (rows.length > 2 ? ` · +${rows.length - 2}` : "") || null, "agreed", source);
    for (const d of list(circuit.disputed)) add("Disputed", typeof d === "string" ? d : (str(obj(d)?.name) ?? disputedKey(d) ?? JSON.stringify(d)), "disputed", source);
  }
  // The address pins are what the run turns on: they sit right under the bus, above the fold.
  const pins = out.findIndex((f) => f.name === "Address pins");
  const bus = out.findIndex((f) => f.name === "Bus");
  if (pins > bus + 1 && bus >= 0) out.splice(bus + 1, 0, ...out.splice(pins, 1));
  return out;
}

/** "firmware calls 0x48; this circuit answers at 0x49", when that is what the bus configuration says. */
function addressMismatch(bus: Json | null): string | null {
  const firmware = num(obj(bus?.firmware)?.address);
  const circuit = num(bus?.address);
  return bus?.device_answers === true && firmware !== null && circuit !== null && firmware !== circuit ? `firmware calls ${hex(firmware)}; this circuit answers at ${hex(circuit)}` : null;
}

/** API JSON -> KitRun. Never throws on a missing field: what is not there is shown as pending or unknown. */
export function normalizeRun(input: unknown): KitRun {
  const outer = obj(input) ?? {};
  const job = obj(outer.job);
  const result = obj(job?.result);
  const raw = result ?? job ?? obj(outer.kit) ?? obj(outer.item) ?? obj(outer.run) ?? outer;
  const head = job ?? raw;
  const rawGate = obj(raw.gate) ?? {};
  const gate = Object.fromEntries(GATES.map(({ key }) => [key, gateStep(GATE_ALIASES[key].map((alias) => rawGate[alias]).find((v) => v !== undefined))])) as Record<GateKey, GateStep>;
  // Lamp 1 is the PlatformIO build of the driver: on a pass it carries that part's sentence, not the circuit's.
  const compileDriver = obj(obj(GATE_ALIASES.compile.map((alias) => rawGate[alias]).find((v) => v !== undefined))?.driver);
  if (gate.compile.state === "pass" && str(compileDriver?.reason)) gate.compile = { state: "pass", detail: str(compileDriver?.reason)! };
  const rawExamples = obj(GATE_ALIASES.examples.map((alias) => rawGate[alias]).find((v) => v !== undefined));
  const status = ["done", "failed", "error"].includes(String(head.status)) ? "done" : "running";
  const contact = obj(GATE_ALIASES.firstContact.map((alias) => rawGate[alias]).find((v) => v !== undefined));
  const bus = obj(contact?.bus);
  const evidence = obj(raw.evidence);
  const spec = obj(obj(raw.facts)?.driver);
  const circuit = obj(raw.circuit);
  const svg = str(raw.svg) ?? str(circuit?.svg);
  const ato = str(raw.ato) ?? str(circuit?.ato) ?? "";
  const model = circuitModel(obj(circuit?.model) ?? circuit, bus);
  const driver = obj(raw.driver);
  // Charged kit runs answer {job, ledger: {credits, debit_tx, reverse_tx, reversed}}: the ledger sits beside the job.
  const ledger = obj(outer.ledger) ?? obj(head.ledger) ?? obj(raw.ledger) ?? {};
  const mutate = str(head.mutate) ?? str(evidence?.mutate) ?? str(obj(raw.input)?.mutate);
  const trace = traceOf(raw.trace ?? contact?.transactions, examplesOf(spec));
  const progress = list(head.progress).filter((l): l is string => typeof l === "string");
  const error = String(head.status) === "error" ? (str(head.error) ?? "the kit job stopped with an error") : null;
  const failed = GATES.find(({ key }) => gate[key].state === "fail");
  const contactFailed = gate.firstContact.state === "fail";
  // The run lamp carries the plain sentence when the bus configuration gives one.
  if (contactFailed && addressMismatch(bus)) gate.firstContact = { state: "fail", detail: addressMismatch(bus)! };
  const lastRead = [...trace].reverse().find((t) => t.dir === "R" && t.ack && t.note);
  return {
    id: str(head.id) ?? "",
    status,
    stage: str(raw.stage) ?? (status === "running" ? (head.cached === true ? "running the stored kit" : (progress.filter((line) => !line.includes("/")).at(-1)?.trim().slice(0, 48) ?? "running")) : status),
    mpn: str(head.mpn) ?? str(raw.mpn) ?? str(obj(raw.input)?.mpn) ?? "",
    mutate: mutate === "no-pullups" || mutate === "flip-strap" || mutate === "swap-bus" ? mutate : null,
    facts: factsOf(raw.facts, model?.firmware?.address ?? model?.address ?? num(evidence?.address)),
    status_line: statusLine(raw.status_line) ?? generatedLine(str(head.generated_at)),
    circuit: svg || model ? { svg, ato, model } : null,
    driver: driver ? { files: driverFiles(driver) } : null,
    provenance: provenanceOf(raw.provenance),
    gate,
    trace,
    proof_level: proofLevel(raw.proof_level ?? evidence?.proof_level, str(evidence?.simulated), trace.length > 0),
    log: list(raw.log).filter((l): l is string => typeof l === "string"),
    reading: reading(raw.reading) ?? (lastRead?.note ? lastRead.note.replace(/^datasheet: /, "") : null),
    reading_raw: lastRead && /^datasheet: /.test(lastRead.note ?? "") && lastRead.bytes ? `0x${lastRead.bytes.replace(/ /g, "")}` : null,
    examples: rawExamples && num(rawExamples.passed) !== null && num(rawExamples.total) !== null ? { passed: num(rawExamples.passed)!, total: num(rawExamples.total)!, ...(str(rawExamples.basis) ? { basis: str(rawExamples.basis)! } : {}) } : null,
    proven: status === "done" ? (typeof head.proven === "boolean" ? head.proven : typeof raw.proven === "boolean" ? raw.proven : GATES.every(({ key }) => gate[key].state === "pass")) : null,
    reason: str(raw.reason) ?? error ?? (contactFailed ? (addressMismatch(bus) ?? gate.firstContact.detail) : null) ?? (failed ? gate[failed.key].detail : null),
    changed: str(evidence?.mutation_applied) ?? str(head.mutation_applied),
    date: str(evidence?.date) ?? str(raw.date),
    ledger: { debit_tx: str(ledger.debit_tx), reverse_tx: str(ledger.reverse_tx), credits: num(ledger.credits), reversed: ledger.reversed === true, balance: num(ledger.balance) },
  };
}

/** GET /api/v1/kit?mpn= -> a KitRun that only carries what the idle screen shows (no gate, no verdict). */
export function normalizeStored(input: unknown): KitRun | null {
  const kit = obj(obj(input)?.kit);
  if (!kit) return null;
  const svg = str(kit.svg);
  // The drawing is made from the circuit JSON; a stored kit without it falls back to the API's own SVG.
  const model = circuitModel(kit.circuit, null);
  return {
    ...normalizeRun({}),
    status: "done",
    stage: "stored",
    mpn: str(kit.mpn) ?? "",
    facts: factsOf(kit.facts, model?.firmware?.address ?? model?.address ?? num(obj(kit.evidence)?.address)),
    status_line: generatedLine(str(kit.generated_at)),
    circuit: svg || model ? { svg, ato: str(kit.ato) ?? "", model } : null,
    driver: { files: driverFiles(kit.driver) },
    provenance: provenanceOf(kit.provenance),
    source: sourceOf(kit),
    proven: null,
  };
}

/** Kept under the name the recorder and older callers use. */
export const normalizeJob = normalizeRun;

export function normalizeLedger(input: unknown): LedgerRow[] {
  return list(obj(input)?.entries)
    .map(obj)
    .filter((e): e is Json => !!e)
    .map((e) => {
      const item = obj(e.item);
      const itemInput = obj(item?.input);
      const kind = e.kind === "reverse" || e.kind === "topup" ? e.kind : "debit";
      const what = item ? `${str(item.kind) ?? "item"}${str(itemInput?.mpn) ? ` ${str(itemInput?.mpn)}` : ""}${str(itemInput?.mutate) ? ` (${str(itemInput?.mutate)})` : ""}` : "";
      return {
        id: str(e.id) ?? "",
        item_id: str(e.item_id),
        kind,
        amount: num(e.amount) ?? 0,
        amount_eur: num(e.amount_eur),
        creem_tx_id: str(e.creem_tx_id),
        creem_event_id: str(e.creem_event_id),
        creem_checkout_id: str(e.creem_checkout_id),
        creem_event_type: str(e.creem_event_type),
        created_at: str(e.created_at) ?? "",
        label: kind === "topup" ? (e.reason === "grant" ? "Test-only stand-in grant" : e.creem_event_type === "subscription.paid" ? "Monthly credits" :
          e.reason === "subscription" && e.creem_event_type === "checkout.completed" ? "Plan checkout completed" :
          String(e.creem_event_type ?? "").startsWith("subscription.") ? String(e.creem_event_type).replace("subscription.", "Plan: ").replaceAll("_", " ") : "Credit pack purchased") :
          kind === "reverse" ? `${what} not proven` : what,
        reversal_of: kind === "reverse" ? (str(e.reversal_of) ?? str(e.reverses)) : null,
        // #239: `cause` is the plain gate text, `reason` a code (kit_run_not_proven). Older drafts put the text in `reason`.
        reason: kind === "reverse" ? (str(e.cause) ?? (/^[a-z_]+$/.test(str(e.reason) ?? "") ? null : str(e.reason))) : null,
      } satisfies LedgerRow;
    });
}

/** GET /api/v1/history -> the captures that state something. Captures that state nothing are dropped. */
export function normalizeHistory(input: unknown): PartHistory | null {
  const h = obj(input);
  if (!h) return null;
  const captures = list(h.captures).map(obj).filter((c): c is Json => !!c && !!str(c.acquired_at)).map((c) => ({
    date: str(c.acquired_at)!.slice(0, 10),
    lifecycle: str(c.lifecycle) && str(c.lifecycle) !== "not stated" ? str(c.lifecycle) : null,
    revision: str(c.datasheet_rev),
  })).filter((c) => c.lifecycle || c.revision);
  return captures.length ? { product_url: str(h.product_url), captures } : null;
}

export function paymentRequired(body: unknown): PaymentRequired {
  const b = obj(body) ?? {};
  return {
    required: num(b.required) ?? num(b.price),
    balance: num(b.balance),
    checkout_url: str(b.checkout_url) ?? str(obj(b.topup)?.checkout_url),
    message: str(obj(b.error)?.message) ?? "Not enough credits.",
  };
}

const errorMessage = (body: unknown, status: number) => str(obj(obj(body)?.error)?.message) ?? `HTTP ${status}`;

export function createApiClient(apiKey: string, base = ""): KitClient {
  const headers = (): Record<string, string> => ({ "content-type": "application/json", ...(apiKey ? { "x-api-key": apiKey } : {}) });
  const json = async (response: Response): Promise<unknown> => response.json().catch(() => null);
  return {
    mock: false,
    async start(part: string, mutate?: Mutation): Promise<StartResult> {
      const mpn = part.trim().toUpperCase();
      try {
        const response = await fetch(`${base}/api/v1/kit`, { method: "POST", headers: headers(), body: JSON.stringify(mutate ? { mpn, mutate } : { mpn }) });
        const body = await json(response);
        if (response.status === 402) return { ok: false, kind: "payment_required", payment: paymentRequired(body) };
        if (!response.ok) return { ok: false, kind: "error", message: response.status === 401 ? "The API key was not accepted (401). Set a customer key." : response.status === 404 ? "POST /api/v1/kit is not deployed here yet (404)." : errorMessage(body, response.status) };
        const b = obj(body) ?? {};
        const id = str(obj(b.job)?.id) ?? str(b.id) ?? str(obj(b.kit)?.id) ?? str(obj(b.item)?.id);
        return id ? { ok: true, id } : { ok: false, kind: "error", message: "The API accepted the job but sent no id." };
      } catch (error) {
        return { ok: false, kind: "error", message: `The API did not answer: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
    async get(id: string): Promise<KitRun> {
      const response = await fetch(`${base}/api/v1/kit/${encodeURIComponent(id)}`, { headers: headers(), cache: "no-store" });
      const body = await json(response);
      if (!response.ok) throw new Error(errorMessage(body, response.status));
      return normalizeRun(body);
    },
    async stored(mpn: string) {
      if (!apiKey || !mpn.trim()) return null;
      const response = await fetch(`${base}/api/v1/kit?mpn=${encodeURIComponent(mpn.trim().toUpperCase())}`, { headers: headers(), cache: "no-store" });
      if (response.status === 404) return null;
      const body = await json(response);
      if (!response.ok) throw new Error(errorMessage(body, response.status));
      const kit = normalizeStored(body);
      if (!kit) throw new Error("The server returned an invalid kit preview.");
      return kit;
    },
    async history(mpn: string) {
      if (!apiKey || !mpn.trim()) return null;
      const response = await fetch(`${base}/api/v1/history?mpn=${encodeURIComponent(mpn.trim().toUpperCase())}`, { headers: headers(), cache: "no-store" });
      return response.ok ? normalizeHistory(await json(response)) : null;
    },
    async balance(signal?: AbortSignal) {
      if (!apiKey) return null;
      const response = await fetch(`${base}/api/v1/balance`, { headers: headers(), cache: "no-store", signal });
      return response.ok ? num(obj(await json(response))?.balance) : null;
    },
    async ledger(signal?: AbortSignal) {
      if (!apiKey) return [];
      const response = await fetch(`${base}/api/v1/ledger`, { headers: headers(), cache: "no-store", signal });
      return response.ok ? normalizeLedger(await json(response)) : [];
    },
  };
}

export function createKitClient(options: { mock: boolean; replay?: boolean; apiKey: string; mockBalance?: number; mockSpeed?: number }): KitClient {
  if (options.mock) return createMockClient({ balance: options.mockBalance, speed: options.mockSpeed });
  if (options.replay) return createReplayClient(replayFixture as unknown as ReplayFixture);
  return createApiClient(options.apiKey);
}
