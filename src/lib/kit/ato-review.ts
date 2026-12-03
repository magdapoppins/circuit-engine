import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kitRoot } from "../check/facts";
import type { LibraryFile } from "../driver/generate";
import { safeName } from "../driver/run";
import { hex, type Spec } from "../driver/spec";
import { type ModuleWiring, parseAtoModule } from "./ato-review-parse";
import { busFromCircuit, firmwareUse } from "./bus";
import { pullupRange } from "./checks";
import { I2C_SOURCE, RAIL, SCL, SDA, fmtValue, selectedRow, strapLevels, withNets, type Circuit, type Passive } from "./circuit";
import { normPin, type CircuitFacts } from "./facts";
import { firstContact } from "./gates";
import { readStoredKit } from "./kit";

export const REVIEW_PASS_MEANS = "Firmware and wiring agree with the datasheet in simulation for the checks run. This does not establish that a physical board will work.";

export interface ReviewKit {
  mpn: string;
  spec: Spec;
  facts: CircuitFacts;
  circuit: Circuit;
  module: ModuleWiring;
  files: LibraryFile[];
}

/** A stored reading or compiled driver alone is not proof: require the matching unmodified kit run. */
export async function loadReviewKit(mpn: string): Promise<ReviewKit | null> {
  const root = kitRoot();
  const dir = join(root, safeName(mpn), "run");
  try {
    const stored = readStoredKit(mpn, root);
    if (!stored?.circuit || !stored.facts.driver || !stored.facts.circuit || !stored.ato || stored.mpn !== mpn) return null;
    if (!["DeviceX.h", "DeviceX.cpp", "examples/Basic/Basic.ino"].every((path) => stored.driver.files.some((f) => f.path === path && f.content))) return null;
    const [receipt, ran] = await Promise.all(["evidence.json", "circuit.json"].map(async (name) => JSON.parse(await readFile(join(dir, name), "utf8"))));
    if (receipt.proven !== true || receipt.mutate !== null || receipt.mpn !== mpn || receipt.datasheet_url !== stored.facts.driver.datasheet_url ||
      ran.mpn !== mpn || ran.fetched_at !== stored.circuit.fetched_at || ran.source_url !== stored.circuit.source_url) return null;
    const parsed = parseAtoModule(stored.ato);
    if (!parsed.ok) return null;
    return { mpn, spec: stored.facts.driver, facts: stored.facts.circuit, circuit: stored.circuit, module: parsed.wiring, files: stored.driver.files };
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

interface DatasheetSpan { url: string; page: number | null; span: string }
interface Mismatch {
  kind: "pin" | "address" | "pullup";
  subject: string;
  expected: string;
  actual: string;
  ato_lines: number[];
  source: DatasheetSpan;
  /** Separate from the datasheet: the assumed I²C range is not a sensor datasheet claim. */
  i2c_reference?: string;
}

// Pin-table entries and address rows survive extraction, but most kits lack exact PDF positions.
// These page numbers were checked against TI's public TMP1075 datasheet SBOS854F (June 2024).
function span(kit: ReviewKit, kind: Mismatch["kind"], entry: string): DatasheetSpan {
  const tmp1075 = kit.mpn === "TMP1075" && /^https:\/\/(?:www\.)?ti\.com\/lit\/ds\/symlink\/tmp1075\.pdf$/i.test(kit.facts.source_url);
  const section = kind === "pin" ? "Pin configuration and functions" : kind === "address" ? "I²C address table" : "Typical application / I²C pull-ups";
  const located = kind === "pin" ? { page: 4, title: "§5 Pin Configuration and Functions" }
    : kind === "address" ? { page: 14, title: "§7.3.2.2, Table 7-2, TMP1075 Address Pins State" }
      : { page: 25, title: "§8.2.1 Design Requirements and Figure 8-1" };
  const storedSource = kind === "pullup" ? kit.facts.pullup_source : kind === "address" ? kit.facts.address_table.find((row) => row.source)?.source : undefined;
  const storedPage = storedSource?.match(/\b(?:page|p\.)\s*(\d+)\b/i)?.[1];
  return { url: kit.facts.source_url, page: storedPage ? Number(storedPage) : tmp1075 ? located.page : null, span: `${storedSource ?? (tmp1075 ? located.title : section)}: ${entry}` };
}

const shown = (net: string | null) => net ?? "open";
const shownAddress = (address: number | null) => address === null ? "not resolved" : hex(address);

export function prepareReview(kit: ReviewKit, wiring: ModuleWiring) {
  const pins = new Map(wiring.pins.map((p) => [p.number, p]));
  const expectedNames = new Map(kit.module.pins.map((p) => [p.number, p.name]));
  const mismatches: Mismatch[] = [];
  const isStrapPin = (name: string, role: string) => role === "address" || kit.facts.address_pins.some((pin) => normPin(pin) === normPin(name));
  const mapped = kit.circuit.part.pins.map((pin) => {
    const actual = pins.get(pin.number);
    pins.delete(pin.number);
    const label = `${pin.number} (${pin.name})`;
    const pinMismatch = (expected: string, found: string) => mismatches.push({ kind: "pin", subject: label, expected, actual: found, ato_lines: actual ? [actual.line] : [], source: span(kit, "pin", `pin ${label}`) });
    if (!actual) pinMismatch("pin declared", "pin missing");
    else if (actual.name !== expectedNames.get(pin.number)) pinMismatch(`signal ${expectedNames.get(pin.number) ?? pin.name}`, `signal ${actual.name}`);
    const net = actual?.net ?? null;
    if (actual && !isStrapPin(pin.name, pin.role)) {
      if (pin.net?.startsWith("EXT_")) {
        if (net && (!net.startsWith("extra:") || wiring.pins.filter((p) => p.net === net).length !== 1)) pinMismatch("open or a dedicated application signal", net);
      } else if (pin.net !== net) pinMismatch(shown(pin.net), shown(net));
    }
    return { ...pin, net };
  });
  for (const extra of pins.values()) {
    mismatches.push({ kind: "pin", subject: `pin ${extra.number}`, expected: "only pins listed in the stored pin table", actual: `extra signal ${extra.name}`, ato_lines: [extra.line], source: span(kit, "pin", "pin list for stored package") });
  }
  const passives: Passive[] = wiring.passives.map(({ ref, kind, value, a, b }) => ({ ref, kind, value, a, b, purpose: kind === "resistor" ? "pullup" : "decoupling", for_pin: null, origin: "datasheet", source_url: kit.facts.source_url }));
  const circuit = withNets({ ...kit.circuit, part: { ...kit.circuit.part, pins: mapped }, passives });
  const firmware = firmwareUse(kit.files);
  const bus = busFromCircuit(circuit, kit.spec, firmware);
  const expectedAddress = firmware.address ?? selectedRow(kit.circuit)?.address ?? null;
  const actualAddress = bus.strap_address;
  if (actualAddress === null || actualAddress !== expectedAddress) {
    const expectedStraps = strapLevels(kit.circuit);
    const actualStraps = strapLevels(circuit);
    const addressSpan = span(kit, "address", `${shownAddress(expectedAddress)} and ${shownAddress(actualAddress)}`);
    for (const pin of kit.circuit.part.pins.filter((p) => isStrapPin(p.name, p.role))) {
      const wanted = expectedStraps[pin.name] ?? pin.net;
      const actual = actualStraps[pin.name] ?? mapped.find((p) => p.number === pin.number)?.net ?? null;
      if (wanted !== actual) {
        const line = wiring.pins.find((p) => p.number === pin.number)?.line;
        mismatches.push({ kind: "address", subject: `${pin.name} (pin ${pin.number})`, expected: shown(wanted), actual: shown(actual), ato_lines: line ? [line] : [], source: addressSpan });
      }
    }
    mismatches.push({ kind: "address", subject: "7-bit I²C address", expected: `${shownAddress(expectedAddress)} (stored driver)`, actual: shownAddress(actualAddress), ato_lines: [], source: addressSpan });
  }

  const resistors = wiring.passives.filter((p) => p.kind === "resistor");
  const isPullup = (p: { a: string; b: string }, net: string) => [p.a, p.b].includes(net) && [p.a, p.b].includes(RAIL);
  const range = pullupRange(circuit.mcu.rail.voltage);
  for (const line of [SDA, SCL]) {
    const pulls = resistors.filter((p) => isPullup(p, line));
    const ohm = 1 / pulls.reduce((sum, p) => sum + 1 / p.value, 0);
    if ((!pulls.length && kit.facts.pullups_required !== false) || (pulls.length && !(ohm >= range.min_ohm && ohm <= range.max_ohm))) {
      const suggested = kit.facts.pullup_ohm === null ? "" : `; stored datasheet recommendation ${fmtValue(kit.facts.pullup_ohm, "Ω")}`;
      mismatches.push({ kind: "pullup", subject: line, expected: `pull-up to ${RAIL} in ${range.min_ohm}–${range.max_ohm} Ω (${range.basis})${suggested}`, actual: pulls.length ? fmtValue(ohm, "Ω") : "no pull-up to the rail", ato_lines: pulls.map((p) => p.line), source: span(kit, "pullup", `bus pull-up guidance, ${line}`), i2c_reference: I2C_SOURCE });
    }
  }
  for (const p of resistors) if (![SDA, SCL].some((line) => isPullup(p, line))) {
    mismatches.push({ kind: "pullup", subject: p.ref, expected: `SDA or SCL to ${RAIL}`, actual: `${p.a} to ${p.b}`, ato_lines: [p.line], source: span(kit, "pullup", "bus pull-up topology") });
  }
  return { bus, mismatches };
}

/** Ignore comments, statement order and component reference names for the failed-design quota. */
export function reviewDesignHash(mpn: string, wiring: ModuleWiring): string {
  const extra = new Map<string, string[]>();
  for (const { number, net } of wiring.pins) if (net?.startsWith("extra:")) extra.set(net, [...(extra.get(net) ?? []), number]);
  const canonical = (net: string | null) => net?.startsWith("extra:") ? `extra:${[...(extra.get(net) ?? [])].sort().join(",")}` : net;
  const pins = wiring.pins.map(({ number, name, net }) => JSON.stringify([number, name, canonical(net)])).sort();
  const passives = wiring.passives.filter((p) => p.kind === "resistor")
    .map(({ value, a, b }) => JSON.stringify([value, ...[canonical(a), canonical(b)].sort()])).sort();
  return createHash("sha256").update(JSON.stringify(["firstack-review", mpn, pins, passives])).digest("hex");
}

export async function runReview(kit: ReviewKit, { bus, mismatches }: ReturnType<typeof prepareReview>) {
  const scratch = await mkdtemp(join(tmpdir(), "firstack-review-"));
  try {
    const run = await firstContact(join(scratch, "contact"), kit.spec, kit.files, bus);
    const verdict = !run.built || run.ended === "crashed or was killed" ? "cannot_judge"
      : !run.pass ? "no_contact" : mismatches.length ? "mismatch" : "contact";
    const summary = verdict === "contact" ? REVIEW_PASS_MEANS : !run.pass ? run.reason : `The stored driver made contact, but the module has ${mismatches.length} wiring mismatch(es).`;
    return {
      mpn: kit.mpn, verdict, summary, mismatches,
      run: { pass: run.pass, reason: run.reason, tried: run.tried.map((a) => hex(a)), transactions: run.transactions.slice(0, 16), address: bus.strap_address === null ? null : hex(bus.strap_address), ended: run.ended, seconds: run.seconds },
      simulation: "Simulated bus; the stored driver compiled for ESP32 (PlatformIO). The same source runs natively against a sensor model built from the same datasheet reading.",
    };
  } finally {
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}
