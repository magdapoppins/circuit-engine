// Small pure helpers between the data and the screen: lamp states, ledger totals, source labels, the claim line.
import { GATES, type CircuitModel, type GateKey, type KitRun, type LedgerRow, type PartHistory, type ProofLevel, type TraceLine } from "./kitTypes";

export type Lamp = "idle" | "running" | "pass" | "fail" | "skipped";

/** Lamps in gate order: the first pending gate of a running job is the one that is lit as running. */
export function lamps(run: KitRun | null): Record<GateKey, Lamp> {
  const out = {} as Record<GateKey, Lamp>;
  let active = run?.status === "running" && (run.driver !== null || GATES.some(({ key }) => run.gate[key].state !== "pending"));
  let failed = false;
  for (const { key } of GATES) {
    const state = run?.gate[key].state ?? "pending";
    if (state === "pass") out[key] = "pass";
    else if (state === "fail") {
      out[key] = "fail";
      failed = true;
    } else if (run?.status === "done") out[key] = failed ? "skipped" : "idle";
    else if (active) {
      out[key] = "running";
      active = false;
    } else out[key] = "idle";
  }
  return out;
}

/** "ti.com · p. 19" */
export function sourceLabel(url: string | null, page: number | null): string {
  if (!url) return "no source";
  let domain = url;
  try {
    domain = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    // keep the raw text
  }
  return page !== null ? `${domain} · p. ${page}` : domain;
}

export interface Totals {
  debited: number;
  returned: number;
  toppedUp: number;
  /** Credits that stayed charged: debits minus reversals. */
  charged: number;
}

export function totals(rows: LedgerRow[]): Totals {
  const sum = (kind: LedgerRow["kind"]) => rows.filter((r) => r.kind === kind).reduce((a, r) => a + r.amount, 0);
  const debited = sum("debit");
  const returned = sum("reverse");
  return { debited, returned, toppedUp: sum("topup"), charged: debited - returned };
}

/** The ledger rows that belong to one run (by item id, or by the debit's transaction id). */
export function rowsOfRun(rows: LedgerRow[], run: KitRun | null): { debit: LedgerRow | null; reverse: LedgerRow | null } {
  if (!run) return { debit: null, reverse: null };
  const mine = rows.filter((r) => (r.item_id !== null && r.item_id === run.id) || (r.creem_tx_id !== null && r.creem_tx_id === run.ledger.debit_tx));
  return { debit: mine.find((r) => r.kind === "debit") ?? null, reverse: mine.find((r) => r.kind === "reverse") ?? null };
}

/** A reversal row with the debit row it returns: by the API's link, else by the item both belong to. */
export function debitOf(rows: LedgerRow[], reversal: LedgerRow): LedgerRow | null {
  const debits = rows.filter((r) => r.kind === "debit");
  return debits.find((r) => reversal.reversal_of !== null && r.id === reversal.reversal_of) ?? debits.find((r) => reversal.item_id !== null && r.item_id === reversal.item_id) ?? null;
}

export interface LedgerLine {
  row: LedgerRow;
  /** Set on a reversal: the debit it is linked to. The line is drawn hanging under that debit. */
  reverses: LedgerRow | null;
}

/** Ledger rows for display, newest first, with every linked reversal moved directly under its debit. */
export function linkedRows(rows: LedgerRow[]): LedgerLine[] {
  const linked = new Map<string, LedgerRow>();
  for (const row of rows) {
    if (row.kind !== "reverse") continue;
    const debit = debitOf(rows, row);
    if (debit && !linked.has(debit.id)) linked.set(debit.id, row);
  }
  const hanging = new Set([...linked.values()].map((r) => r.id));
  const out: LedgerLine[] = [];
  for (const row of rows) {
    if (hanging.has(row.id)) continue;
    out.push({ row, reverses: null });
    const reversal = linked.get(row.id);
    if (reversal) out.push({ row: reversal, reverses: row });
  }
  return out;
}

export const hexAddress = (address: number) => `0x${address.toString(16).toUpperCase().padStart(2, "0")}`;

/** "W 0x48 ACK  01", "R 0x48 ACK  0C 80", "W 0x48 NACK" */
export const traceText = (t: TraceLine) => `${t.dir} ${hexAddress(t.address)} ${t.ack ? "ACK " : "NACK"} ${t.bytes}`.trimEnd();

/** Wording from docs/VISION.md "Wording rules". Do not rephrase: the run is a host build of the generated sketch
 *  against a simulated I2C bus and sensor model; PlatformIO compiles the same sketch for ESP32. */
export const BRAND = "CIRCUIT ENGINE";
export const TAGLINE = "First contact, or your credit back.";
export const CAPTION = "SIMULATED BUS · CREEM TEST MODE";
export const BADGE_PROVEN = "PROVEN";
export const BADGE_UNPROVEN = "NOT PROVEN";
export const PROVEN_SUB = "Firmware and wiring agree with the datasheet in simulation.";
export const UNPROVEN_SUB = "not charged · credit returned";
export const NOT_PROVEN_LINE = "not proven: timing on real silicon, analog values, pin numbers, layout";
export const CLAIM_CIRCUIT = "draft; compiles in atopile and passes our datasheet-consistency checks";

/** What ran, for the line under the badge. */
export function proofLevelText(level: ProofLevel | null): string {
  if (level === "host-model") return "the generated sketch, built on the host, on a simulated I2C bus and sensor model";
  if (level === "compiled-only") return "compiled only, nothing ran";
  return "not reported by the API";
}

/** "datasheet example 0x0010 → 0.125 °C, 11 of 11 matched": the reading is a printed example, not a temperature in the room. */
export function readingLabel(run: KitRun): string | null {
  const count = run.examples ? `${run.examples.passed} of ${run.examples.total} matched` : null;
  if (!run.reading) return count ? `datasheet examples: ${count}` : null;
  return `datasheet example ${run.reading_raw ? `${run.reading_raw} → ` : ""}${run.reading}${count ? `, ${count}` : ""}`;
}

/** Lamp 1's detail on a pass: the PlatformIO build is the stored kit's, so it says when that was. */
export const compileDetail = (builtAt: string | null) => (builtAt ? `passed · built ${asOf(builtAt)} (stored kit)` : "the driver and its sketch build for esp32dev");

/** "maker's page: Active on 2019-06-20, datasheet REV D on 2026-11-30"; null when no capture states anything. */
export function historyLine(history: PartHistory | null): string | null {
  if (!history) return null;
  const states = history.captures.filter((c) => c.lifecycle).map((c) => `${c.lifecycle} on ${c.date}`);
  const revision = [...history.captures].reverse().find((c) => c.revision);
  const parts = [...states, ...(revision ? [`datasheet ${revision.revision} on ${revision.date}`] : [])];
  return parts.length ? `maker's page: ${parts.join(", ")}` : null;
}

/** "ti.com" */
export const domainOf = (url: string | null) => (url ? sourceLabel(url, null) : null);

/** A CREEM transaction id short enough for a card: "tx_4Kd9…x81Q". */
export const shortTx = (id: string | null | undefined) => (!id ? null : id.length > 16 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id);

/** "−100 cr (EUR 9.50)" */
export const moneyText = (sign: "−" | "+" | "", credits: number, euros: number) => `${sign}${credits} cr (EUR ${euros.toFixed(2)})`;

/** Ledger rows of the runs started in this browser session, and their totals. Returned can never exceed charged. */
export function sessionRows(rows: LedgerRow[], ids: readonly string[]): LedgerRow[] {
  return rows.filter((r) => r.item_id !== null && ids.includes(r.item_id) && r.kind !== "topup");
}

/** What the screen shows of a run while its lamps are released one by one: gates after `released` stay pending,
 *  and the verdict, the reading and the reversal wait for `verdict`. The data is the job's own; only its timing is spread. */
export function revealRun(run: KitRun, released: number, verdict: boolean): KitRun {
  if (verdict) return run;
  const gate = Object.fromEntries(GATES.map(({ key }, index) => [key, index < released ? run.gate[key] : { state: "pending", detail: "" }])) as KitRun["gate"];
  const contact = released > GATES.findIndex((g) => g.key === "firstContact");
  return { ...run, gate, status: "running", stage: run.status === "done" ? "running the stored kit" : run.stage, proven: null, reason: null, reading: null, trace: contact ? run.trace : [], ledger: { ...run.ledger, reversed: false, reverse_tx: null } };
}

/** How many gates, from the first, the job has decided (all of them once it is done). */
export const decidedGates = (run: KitRun) => (run.status === "done" ? GATES.length : GATES.findIndex(({ key }) => run.gate[key].state === "pending") === -1 ? GATES.length : GATES.findIndex(({ key }) => run.gate[key].state === "pending"));

export interface CircuitFaults {
  /** Address pins tied to another level than the address the firmware calls needs. */
  straps: string[];
  /** The part's SDA pin sits on the clock net or its SCL pin on the data net. */
  swapped: boolean;
  /** Bus nets without a pull-up resistor. */
  noPullup: string[];
  /** One line for the drawing, when something is wrong. */
  note: string | null;
}

/** What is wrong in the circuit as drawn, read from the circuit itself (not from which button was pressed). */
export function circuitFaults(model: CircuitModel): CircuitFaults {
  const wanted = model.firmware?.straps ?? null;
  const straps = wanted ? model.straps.filter((s) => wanted[s.pin] !== undefined && wanted[s.pin] !== s.level).map((s) => s.pin) : [];
  const pinNet = (role: string) => model.pins.find((p) => p.role === role)?.net ?? null;
  const swapped = pinNet("i2c_sda") === model.scl.net || pinNet("i2c_scl") === model.sda.net;
  const pulled = (net: string) => model.passives.some((p) => p.purpose === "pullup" && (p.a === net || p.b === net));
  const noPullup = [model.sda.net, model.scl.net].filter((net) => !pulled(net));
  const note = straps.length
    ? `${straps.join(", ")} flipped: answers at ${model.address !== null ? hexAddress(model.address) : "no listed address"}${model.firmware ? `, firmware calls ${hexAddress(model.firmware.address)}` : ""}`
    : swapped
      ? "SDA and SCL swapped at the part"
      : noPullup.length
        ? `no pull-up on ${noPullup.join(" and ")}`
        : null;
  return { straps, swapped, noPullup, note };
}

/** The job says what its break changed as soon as it starts ("ADD0 moved from GND to SUPPLY: the datasheet's
 *  table gives 0x49 instead of 0x48"), but sends the changed circuit only when it is done. Until then the stored
 *  circuit is drawn with that one change applied. null when the sentence is not a strap move we can read. */
export function withStrapMoved(model: CircuitModel, changed: string | null | undefined): CircuitModel | null {
  const match = changed?.match(/^(\w+) moved from (\w+) to (\w+): .*gives 0x([0-9a-f]{2}) instead of 0x([0-9a-f]{2})/i);
  if (!match) return null;
  const [, pin, from, to, now, before] = match;
  const strap = model.straps.find((s) => s.pin === pin);
  if (!strap || strap.level !== from) return null;
  const netOf = (level: string) => (level === "SUPPLY" ? model.rail.net : level === "GND" ? model.ground : null);
  if (!netOf(to)) return null;
  return {
    ...model,
    straps: model.straps.map((s) => (s.pin === pin ? { ...s, level: to } : s)),
    pins: model.pins.map((p) => (p.name === pin ? { ...p, net: netOf(to) } : p)),
    address: parseInt(now, 16),
    firmware: { address: parseInt(before, 16), straps: Object.fromEntries(model.straps.map((s) => [s.pin, s.level])) },
  };
}

/** What a finished break run actually did, for the note on its button: the gate's answer replaces the expectation. */
export function breakOutcome(run: KitRun | null): string | null {
  if (!run || run.status !== "done" || !run.mutate || run.proven === null) return null;
  if (run.proven) return "not caught: the run passed";
  if (run.gate.compile.state === "fail" || run.gate.checks.state === "fail") return "caught before the run";
  return "passes every static check";
}

/** "5 kΩ", "100 nF" */
export function passiveValue(value: number, unit: "Ω" | "F"): string {
  const steps: [number, string][] = unit === "Ω" ? [[1e6, "M"], [1e3, "k"], [1, ""]] : [[1e-6, "µ"], [1e-9, "n"], [1e-12, "p"]];
  const [scale, prefix] = steps.find(([s]) => value >= s * 0.9999) ?? steps[steps.length - 1];
  return `${Number((value / scale).toPrecision(3))} ${prefix}${unit}`;
}

export const isoDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

export const maskKey = (key: string) => (key.length > 10 ? `${key.slice(0, 5)}…${key.slice(-4)}` : key ? "set" : "");

export const shortTime = (iso: string) => {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}:${String(date.getSeconds()).padStart(2, "0")}`;
};

/** An ISO time from the API as local "2026-12-03 12:00"; anything else is shown as sent. */
export const asOf = (value: string) => {
  const date = /^\d{4}-\d{2}-\d{2}T/.test(value) ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? `${isoDate(date)} ${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}` : value;
};
