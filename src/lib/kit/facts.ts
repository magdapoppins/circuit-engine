// Circuit facts: what the typical application circuit needs from the datasheet (pins, supply, address straps,
// pull-ups, decoupling). Read with Keenable typed fetch from the SAME document the driver facts came from,
// each pass at least twice; only facts two readings agree on are kept (same rule as src/lib/driver/spec.ts).
// Ported from the circuit prototype (spikes/circuit/extract.py, reask.py, pipeline.py merge).
import { agree, hex, parseHex, type Disputed, type Facts } from "../driver/spec";
import { fetchTyped, type FetchResult } from "../keenable";

export type Role = "supply" | "ground" | "i2c_sda" | "i2c_scl" | "address" | "no_connect" | "other";
/** Where a pin goes in the minimal I2C circuit. */
export type Tie = "supply" | "ground" | "open" | "external";
/** What an address pin is tied to, as the datasheet's address table words it. */
export type Level = "GND" | "SUPPLY" | "SDA" | "SCL" | "OPEN";

export interface PinFact {
  number: string;
  name: string;
  role: Role;
  tie: Tie;
  function: string;
}

export interface AddressRow {
  address: number;
  /** Address pin name -> level. Empty for a fixed address. */
  straps: Record<string, Level>;
  /** Ordering code when the address is fixed per part variant. */
  variant: string | null;
  /** Set when the row is not from an agreed address table but from a statement in the text (fixedaddr.ts). */
  source?: string;
}

export interface CircuitFacts {
  mpn: string;
  source_url: string;
  fetched_at: string;
  package: string | null;
  pins: PinFact[];
  supply: { pin: string; min_v: number; max_v: number; abs_max_v: number | null }[];
  /** null = the readings did not agree. */
  pullups_required: boolean | null;
  pullup_ohm: number | null;
  /** Set when the value was not agreed from the text: "figure on page N (image reading)". */
  pullup_source?: string;
  address_pins: string[];
  address_table: AddressRow[];
  /** `source` is set when the value was read from a figure (figure.ts) and not agreed from the text. */
  decoupling: { pin: string; farad: number; source?: string }[];
  /** Why no address could be taken: no table was agreed and the text states no single address. Never guessed. */
  address_cannot_judge?: string;
  /** What the page reader was asked after the text readings, and what it settled (figure.ts). Absent when it did not run. */
  figure?: import("./figure").FigureRecord;
  agreed: number;
  disputed: Disputed[];
}

const S = (description: string) => ({ type: "string", description });
const N = (description: string) => ({ type: "number", description });
const E = (values: string[], description: string) => ({ type: "string", enum: values, description });
const L = (description: string, properties: Record<string, unknown>) => ({
  type: "array",
  description,
  items: { type: "object", properties, required: Object.keys(properties) },
});
const O = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });

const ROLES = ["supply", "ground", "i2c_sda", "i2c_scl", "i2c_address_select", "interface_select", "alert_or_interrupt_output", "reset_or_enable_input", "analog_input", "no_connect", "thermal_pad", "other"];
const TIES = ["supply", "ground", "open", "mcu", "external_component", "either_supply_or_ground"];
const LEVELS = ["GND", "SUPPLY", "SDA", "SCL", "OPEN"];

interface Pass {
  name: string;
  schema: Record<string, unknown>;
  facts: (raw: Record<string, unknown>) => Facts;
  /** Fact-key prefixes that must be agreed; a third reading is made when one is missing. */
  required: string[];
}

const str = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object") : [];
const sig = (value: number) => String(Number(value.toPrecision(3)));

/** Pin names are compared without spaces, case and decoration: "V+" = "v +", "ADD0" = "Add0". */
export const normPin = (name: string) => name.toUpperCase().replace(/[^A-Z0-9+#]/g, "");

const SI: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, "µ": 1e-6, "μ": 1e-6, m: 1e-3, "": 1, k: 1e3, K: 1e3, M: 1e6 };
/** "0.1 µF" -> 1e-7, "4.7 kΩ" -> 4700, "100nF" -> 1e-7; no number with a unit -> null. */
export function parseValue(text: unknown): number | null {
  if (typeof text === "number") return text > 0 ? text : null;
  const match = /(\d+(?:\.\d+)?)\s*([pnuµμmkKM]?)\s*(?:F|Ω|ohm|Ohm|R\b)/.exec(String(text ?? ""));
  // PDF fonts mangle the micro sign ("0.01\u0395F"): one non-ASCII glyph before F can only be micro, every other prefix is ASCII.
  const mangled = match ? null : /(\d+(?:\.\d+)?)\s*[^\x00-\x7f]\s*F\b/.exec(String(text ?? ""));
  if (mangled) return Number(mangled[1]) * 1e-6 || null;
  if (!match) return null;
  const value = Number(match[1]) * SI[match[2]];
  return value > 0 ? value : null;
}

function roleOf(raw: string): Role {
  if (raw === "supply" || raw === "ground" || raw === "i2c_sda" || raw === "i2c_scl" || raw === "no_connect") return raw;
  if (raw === "thermal_pad") return "ground";
  if (raw === "i2c_address_select") return "address";
  return "other";
}

function tieOf(raw: string): Tie {
  if (raw === "supply") return "supply";
  if (raw === "ground" || raw === "either_supply_or_ground") return "ground";
  if (raw === "open") return "open";
  return "external";
}

function put(facts: Facts, key: string, cmp: string, value: unknown) {
  if (!facts.has(key)) facts.set(key, { key, cmp, value });
}

export function pinFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  const pkg = str(raw.package);
  if (pkg) put(facts, "package", pkg.toUpperCase().replace(/[^A-Z0-9]/g, ""), pkg);
  const pins = list(raw.pins);
  for (const pin of pins) {
    const number = str(pin.number) || (typeof pin.number === "number" ? String(pin.number) : "");
    const name = str(pin.name);
    if (!number || !name) continue;
    const role = roleOf(str(pin.role));
    put(facts, `pin:${number}`, `${normPin(name)}|${role}`, { number, name, role, function: str(pin.function).slice(0, 160) });
    put(facts, `tie:${number}`, tieOf(str(pin.tie_when_minimal)), tieOf(str(pin.tie_when_minimal)));
  }
  if (pins.length) put(facts, "pin_count", String(pins.length), pins.length);
  return facts;
}

export function busFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  for (const supply of list(raw.supply_pins)) {
    const pin = normPin(str(supply.pin_name));
    const min = num(supply.min_v);
    const max = num(supply.max_v);
    if (!pin || min === null || max === null || max <= 0 || min > max) continue;
    put(facts, `supply:${pin}`, `${sig(min)}|${sig(max)}`, { pin: str(supply.pin_name), min_v: min, max_v: max });
    const absMax = num(supply.abs_max_v);
    if (absMax !== null && absMax >= max) put(facts, `absmax:${pin}`, sig(absMax), absMax);
  }
  if (typeof raw.i2c_pullups_required === "boolean") put(facts, "pullups_required", String(raw.i2c_pullups_required), raw.i2c_pullups_required);
  const pullup = num(raw.i2c_pullup_ohm);
  if (pullup !== null && pullup >= 100 && pullup <= 1e6) put(facts, "pullup_ohm", sig(pullup), pullup);
  const addressPins = (Array.isArray(raw.i2c_address_pins) ? raw.i2c_address_pins : []).map(str).filter(Boolean);
  put(facts, "address_pins", addressPins.map(normPin).sort().join(",") || "none", addressPins);
  for (const row of list(raw.i2c_address_table)) {
    // The printed binary form wins: readings convert binary to hex wrongly more often than they misread it.
    const binary = str(row.address_binary).replace(/[^01]/g, "");
    const address = binary.length === 7 ? parseInt(binary, 2) : parseHex(row.address_hex);
    if (address === null || address <= 0x02 || address > 0x7f) continue;
    const straps: Record<string, Level> = {};
    for (const level of list(row.pin_levels)) {
      const pin = str(level.pin_name);
      const to = str(level.connect_to).toUpperCase();
      if (pin && LEVELS.includes(to)) straps[pin] = to as Level;
    }
    const cmp = Object.entries(straps).map(([pin, level]) => `${normPin(pin)}=${level}`).sort().join(",") || "fixed";
    put(facts, `addr:${hex(address)}`, cmp, { address, straps, variant: str(row.variant) || null });
  }
  return facts;
}

export function decouplingFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  for (const cap of list(raw.decoupling)) {
    const pin = normPin(str(cap.supply_pin_name));
    const farad = parseValue(cap.value);
    if (!pin) continue;
    if (cap.stated === true && farad !== null && farad < 1e-2) put(facts, `decap:${pin}`, sig(farad), { pin: str(cap.supply_pin_name), farad });
    else put(facts, `decap:${pin}`, "not stated", null);
  }
  return facts;
}

export const PASSES: Pass[] = [
  {
    name: "pins",
    facts: pinFacts,
    required: ["pin:"],
    schema: O({
      package: S("package name of the FIRST / main package in the pin configuration section, e.g. DFN-4, WSON-6, SOT-23-8"),
      pins: L("EVERY pin of that one package, one entry per pin number, from the pin configuration / pin functions table", {
        number: S("pin number in that package"),
        name: S("pin name exactly as printed in the pin table"),
        role: E(ROLES, "electrical role of the pin"),
        function: S("one-line description from the pin table"),
        tie_when_minimal: E(TIES, "where this pin goes in the minimal typical I2C application circuit with a 3.3 V microcontroller"),
      }),
    }),
  },
  {
    name: "bus",
    facts: busFacts,
    required: ["supply:", "addr:", "pullups_required"],
    schema: O({
      supply_pins: L("every supply input pin with its recommended operating range", {
        pin_name: S("supply pin name exactly as printed in the pin table"),
        min_v: N("recommended operating minimum supply voltage, volts"),
        max_v: N("recommended operating maximum supply voltage, volts"),
        abs_max_v: N("absolute maximum rating of this pin, volts; 0 if not stated"),
      }),
      i2c_pullups_required: { type: "boolean", description: "true if SDA/SCL are open-drain and need external pull-up resistors" },
      i2c_pullup_ohm: N("the pull-up resistor value in ohms the datasheet recommends or shows for SDA/SCL; 0 if it gives none"),
      i2c_address_pins: { type: "array", items: { type: "string" }, description: "names (exactly as in the pin table) of the pins that select the I2C address; empty if the address is fixed" },
      i2c_address_table: L("EVERY possible 7-bit I2C address (not the shifted 8-bit byte) and what selects it, one entry per address", {
        address_binary: S("the 7-bit address in binary exactly as the table prints it, e.g. 1001000; empty string if the table has no binary column"),
        address_hex: S("the same 7-bit address in hex, e.g. 0x48 for 1001000; always between 0x08 and 0x77"),
        variant: S("ordering code / part variant that has this address when the address is fixed per variant; empty string when address pins select it"),
        pin_levels: L("for this address: what EACH address pin is connected to; empty when the address is fixed", {
          pin_name: S("address pin name exactly as in the pin table"),
          connect_to: E(LEVELS, "GND = ground / low, SUPPLY = the supply pin (V+, VS, VDD) / high, SDA / SCL = tied to that bus line, OPEN = left floating"),
        }),
      }),
    }),
  },
  {
    name: "decoupling",
    facts: decouplingFacts,
    required: ["decap:"],
    schema: O({
      decoupling: L("one entry per supply pin: the decoupling / bypass capacitor the datasheet requires or recommends between that pin and ground (text, application circuit, figure labels or layout section)", {
        supply_pin_name: S("supply pin name exactly as printed in the pin table"),
        stated: { type: "boolean", description: "true if the datasheet gives a capacitor value for this pin" },
        value: S("capacitor value with unit exactly as printed, e.g. 100nF or 0.1uF; empty string if not stated"),
        placement_note: S("placement guidance, or empty string"),
      }),
    }),
  },
];

/** Same schema with the properties in another order, so no reading is a replay of an earlier request. */
function variant(schema: Record<string, unknown>, run: number): Record<string, unknown> {
  const entries = Object.entries(schema.properties as Record<string, unknown>);
  if (run % 2 === 1) entries.reverse();
  return { ...schema, properties: Object.fromEntries(entries), description: `Circuit facts, reading ${run + 1}.` };
}

export interface FactsCall {
  pass: string;
  run: number;
  seconds: number;
  usd: number | null;
  error?: string;
}

export interface FactsExtraction {
  facts: CircuitFacts | null;
  calls: FactsCall[];
  /** What each reading returned (derived fields, not page text), for audit. */
  raw_runs: { pass: string; run: number; structured: unknown }[];
  keenable_usd: number;
  seconds: number;
  error?: string;
}

/** Agreed fact map -> CircuitFacts. Pure, so tests can feed it fixed readings. */
export function buildFacts(meta: { mpn: string; source_url: string; fetched_at: string }, runsPerPass: Facts[][]): CircuitFacts {
  const agreed = new Map<string, unknown>();
  const disputed: Disputed[] = [];
  for (const runs of runsPerPass) {
    const result = agree(runs);
    for (const [key, value] of result.agreed) agreed.set(key, value);
    // Something only one of three readings mentions (a thermal pad as "pin 7") is agreed NOT to be there.
    disputed.push(...result.disputed.filter((d) => !(runs.length >= 3 && d.seen.length === 1)));
  }
  const prefixed = <T>(prefix: string) => [...agreed.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value as T] as const);
  const pins: PinFact[] = prefixed<Omit<PinFact, "tie">>("pin:")
    .map(([number, pin]) => ({ ...pin, tie: (agreed.get(`tie:${number}`) as Tie | undefined) ?? "external" }))
    .sort((a, b) => a.number.localeCompare(b.number, undefined, { numeric: true }));
  // A pin table is only usable whole: one disputed pin drops the count check in checks.ts.
  const byNorm = new Map(pins.map((pin) => [normPin(pin.name), pin.name]));
  const supplyPins = pins.filter((pin) => pin.role === "supply");
  /** Facts from another pass name the pin their own way; map it back to the pin table. */
  const tablePin = (name: string, fallback: PinFact[]) => {
    const key = normPin(name);
    if (byNorm.has(key)) return byNorm.get(key)!;
    const part = pins.find((pin) => pin.name.split(/[/,() ]+/).some((piece) => normPin(piece) === key));
    if (part) return part.name;
    return fallback.length === 1 ? fallback[0].name : name;
  };
  const supply = prefixed<{ pin: string; min_v: number; max_v: number }>("supply:").map(([key, value]) => ({
    ...value,
    pin: tablePin(value.pin, supplyPins),
    abs_max_v: (agreed.get(`absmax:${key}`) as number | undefined) ?? null,
  }));
  const addressPinFacts = pins.filter((pin) => pin.role === "address");
  const address_table = prefixed<AddressRow>("addr:")
    .map(([, row]) => ({ ...row, straps: Object.fromEntries(Object.entries(row.straps).map(([pin, level]) => [tablePin(pin, addressPinFacts), level])) }))
    .sort((a, b) => a.address - b.address);
  const address_pins = [...new Set(address_table.flatMap((row) => Object.keys(row.straps)))];
  const decoupling = prefixed<{ pin: string; farad: number } | null>("decap:")
    .filter((entry): entry is readonly [string, { pin: string; farad: number }] => entry[1] !== null)
    .map(([, cap]) => ({ pin: tablePin(cap.pin, supplyPins), farad: cap.farad }));
  return {
    mpn: meta.mpn,
    source_url: meta.source_url,
    fetched_at: meta.fetched_at,
    package: (agreed.get("package") as string | undefined) ?? null,
    pins,
    supply,
    pullups_required: agreed.has("pullups_required") ? (agreed.get("pullups_required") as boolean) : null,
    pullup_ohm: (agreed.get("pullup_ohm") as number | undefined) ?? null,
    address_pins,
    address_table,
    decoupling,
    agreed: agreed.size,
    disputed,
  };
}

// Keenable asks for spacing between calls; one queue for this module.
let lastCall = Promise.resolve();
function spaced<T>(work: () => Promise<T>, gapMs = 600): Promise<T> {
  const turn = lastCall.then(() => new Promise<void>((resolve) => setTimeout(resolve, gapMs)));
  lastCall = turn;
  return turn.then(work);
}

export async function extractCircuitFacts(mpn: string, url: string, log: (line: string) => void = () => {}): Promise<FactsExtraction> {
  const started = Date.now();
  const calls: FactsCall[] = [];
  const raw_runs: FactsExtraction["raw_runs"] = [];
  async function runPass(pass: Pass, run: number): Promise<Facts | null> {
    const t = Date.now();
    let result: FetchResult<Record<string, unknown>> | undefined;
    let error: string | undefined;
    try {
      [result] = await spaced(() => fetchTyped([url], variant(pass.schema, run), { maxChars: 400_000, timeoutMs: 240_000, retries: 1 }));
      if (result?.error) error = `${result.error.code ?? result.error.status}: ${result.error.message ?? ""}`.slice(0, 200);
      else if (!result?.structured) error = "no structured result";
    } catch (caught) {
      error = String(caught).slice(0, 200);
    }
    calls.push({ pass: pass.name, run, seconds: (Date.now() - t) / 1000, usd: result?.usage?.cost?.amount ?? null, error });
    log(`  circuit ${pass.name} reading ${run + 1}: ${error ?? "ok"} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    if (error || !result?.structured) return null;
    raw_runs.push({ pass: pass.name, run, structured: result.structured });
    return pass.facts(result.structured);
  }
  const perPass = await Promise.all(
    PASSES.map(async (pass) => {
      const runs = (await Promise.all([runPass(pass, 0), runPass(pass, 1)])).filter((r): r is Facts => !!r);
      const { agreed, disputed } = agree(runs);
      const missing = pass.required.some((prefix) => ![...agreed.keys()].some((key) => key.startsWith(prefix)));
      if (runs.length < 2 || disputed.length || missing) {
        const third = await runPass(pass, 2);
        if (third) runs.push(third);
      }
      return runs;
    }),
  );
  const done = (facts: CircuitFacts | null, error?: string): FactsExtraction => ({
    facts,
    calls,
    raw_runs,
    keenable_usd: Number(calls.reduce((sum, call) => sum + (call.usd ?? 0), 0).toFixed(4)),
    seconds: (Date.now() - started) / 1000,
    error,
  });
  if (!perPass[0].length) return done(null, "the pin table could not be read from the datasheet");
  return done(buildFacts({ mpn, source_url: url, fetched_at: new Date().toISOString() }, perPass));
}
