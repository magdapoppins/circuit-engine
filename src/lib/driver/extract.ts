// Part number -> manufacturer datasheet (Keenable search) -> typed fetch in passes -> agreed spec.
import { fetchTyped, search, type FetchResult } from "../keenable";
import {
  agree,
  buildSpec,
  exampleFacts,
  identityFacts,
  mapFacts,
  measurementFacts,
  operationFacts,
  type Facts,
  type Spec,
} from "./spec";

import { sourceCandidate, type SourceKind } from "./source";

const S = (description: string) => ({ type: "string", description });
const N = (description: string) => ({ type: "number", description });
const I = (description: string) => ({ type: "integer", description });
const B = (description: string) => ({ type: "boolean", description });
const L = (description: string, properties: Record<string, unknown>) => ({
  type: "array",
  description,
  items: { type: "object", properties, required: Object.keys(properties) },
});
const O = (properties: Record<string, unknown>) => ({ type: "object", properties, required: Object.keys(properties) });

const SOURCE = {
  register_address_hex: S("for register devices: address of the (first, lowest-address) data register holding this value, hex like 0x00; empty string for command devices"),
  command_code_hex: S("the exact documented command byte(s) whose response holds this raw word, hex like 0xFD or 0x2400; empty string for register devices or for a documented direct read with no command bytes"),
};

interface Pass {
  name: string;
  schema: Record<string, unknown>;
  facts: (raw: Record<string, unknown>) => Facts;
  /** Fact-key prefixes this pass must produce; a third run is made when one is missing. */
  required: string[];
  /** Re-ask: a fourth reading that is pointed at facts only one run reported. It still has to match one. */
  reask?: (singles: string[]) => string | null;
}

export const PASSES: Pass[] = [
  {
    name: "identity",
    facts: identityFacts,
    required: ["addr:"],
    schema: O({
      manufacturer: S("manufacturer of the part"),
      datasheet_revision: S("revision and date of this datasheet as printed"),
      bus: S("digital bus of the part, e.g. I2C"),
      i2c_addresses_hex: { type: "array", items: { type: "string" }, description: "every possible 7-bit I2C address (not the shifted 8-bit read/write byte) as hex like 0x48; the default or first listed one first" },
      register_width_bits: I("width in bits of ONE addressed register (8 or 16); for command devices the width of one data word"),
      multi_byte_lsb_first: B("true when the least significant byte of a multi-byte value is transferred first or sits at the lower register address; false when the most significant byte comes first"),
      supply_min_v: N("minimum supply voltage in volts"),
      supply_max_v: N("maximum supply voltage in volts"),
    }),
  },
  {
    name: "map",
    facts: mapFacts,
    required: [],
    schema: O({
      registers: L("the complete register map, every register from every table (empty for command devices)", {
        name: S("register name"),
        address_hex: S("register or pointer address in hex like 0x01"),
        width_bits: I("register width in bits (8 or 16)"),
        access: S("R, W or RW"),
        reset_value_hex: S("power-on reset value in hex, empty string if not stated"),
        bit_fields: L("every bit field of this register", {
          name: S("field name"),
          msb: I("highest bit number of the field"),
          lsb: I("lowest bit number of the field"),
          description: S("meaning of the field and of its values, short"),
        }),
      }),
      commands: L("every I2C command of a command device (empty for register devices)", {
        name: S("command name"),
        code_hex: S("command byte(s) in hex like 0xFD or 0x2400"),
        response_bytes: I("number of bytes the device returns after this command, including CRC bytes; 0 if none"),
        max_duration_ms: N("maximum time in milliseconds before the response can be read; 0 if immediate"),
      }),
    }),
  },
  {
    name: "operation",
    facts: operationFacts,
    required: ["crc", "start:"],
    schema: O({
      power_up_ms: N("maximum time in milliseconds from power-on until the device accepts I2C communication"),
      conversion_time_ms: N("maximum time in milliseconds one measurement or conversion takes in the power-on default configuration"),
      start_writes: L("register writes that are REQUIRED after power-up before the first valid measurement can be read at otherwise default settings (leaving shutdown or power-down, enabling the ADC, triggering a one-shot). Empty when the device measures continuously right after power-up, and empty for command devices", {
        register_address_hex: S("register address in hex"),
        mask_hex: S("mask of the bits that must be set by this write, hex"),
        value_hex: S("value of those bits (already in register position), hex"),
        purpose: S("what the write does"),
      }),
      crc: O({
        present: B("true when data read from the device carries a CRC/checksum byte"),
        polynomial_hex: S("CRC-8 polynomial in hex like 0x31; empty string when no CRC"),
        init_hex: S("CRC initial value in hex; empty string when no CRC"),
        xor_out_hex: S("final XOR value in hex (0x00 if none); empty string when no CRC"),
      }),
    }),
  },
  {
    name: "measurements",
    facts: measurementFacts,
    required: ["meas:"],
    reask: (singles) => {
      const sources = [...new Set(singles.filter((k) => k.startsWith("meas:")).map((k) => k.slice(5).split("@")[0].replace(/^reg/, "register ").replace(/^cmd/, "command 0x")))];
      return sources.length ? `Make sure to cover, where the datasheet describes them, the values read from: ${sources.join(", ")}.` : null;
    },
    schema: O({
      measurements: L("every physical quantity the device measures and where its raw value is read, in the power-on default configuration", {
        quantity: S("physical quantity in snake_case English, e.g. temperature, relative_humidity, illuminance, bus_voltage, shunt_voltage, magnetic_field_x"),
        unit: S("output unit of the conversion; the scale coefficient (per raw LSB) and offset must use this unit. For 10 µV/LSB use 1e-5 with unit V or 0.01 with unit mV, never mix the two"),
        ...SOURCE,
        byte_offset: I("for command devices: index of the first byte of this value in the response frame, counting CRC bytes (0 = first byte); 0 for register devices"),
        n_bytes: I("number of data bytes that hold the raw value (without CRC bytes), e.g. 2 for a 16-bit register"),
        lsb_first: B("true when the least significant byte comes first on the bus or sits at the lower register address"),
        field_msb: I("highest bit of the value inside the n_bytes word (bit 0 = least significant bit of the whole word)"),
        field_lsb: I("lowest bit of the value inside the n_bytes word; 0 when the value is right-aligned and uses the whole word"),
        signed: B("true when the raw field is a two's complement signed number"),
        linear: B("true when physical = field_value * scale_numerator / scale_denominator + offset describes the conversion exactly"),
        scale_numerator: N("numerator of the scale factor (e.g. 175 for 175/65535, or 0.0078125 for an LSB of 7.8125 m°C); 0 when not linear"),
        scale_denominator: N("denominator of the scale factor (1 when the scale is a plain LSB size); 0 when not linear"),
        offset: N("constant added after scaling, in the same output unit (e.g. -45); 0 when none"),
        formula: S("the conversion formula exactly as the datasheet gives it, with units"),
      }),
    }),
  },
  {
    name: "examples",
    facts: exampleFacts,
    required: [],
    schema: O({
      worked_examples: L("every numeric example PRINTED in the datasheet that pairs a raw digital output value with the physical value it stands for (tables such as 'temperature vs digital output', worked calculations), valid in the power-on default configuration. Exclude CRC/checksum examples: a CRC of a raw word is not a physical value. Do not invent or compute examples that are not printed", {
        quantity: S("physical quantity in snake_case English, e.g. temperature"),
        unit: S("unit of the physical value, e.g. C, %RH, lx, V, mV"),
        ...SOURCE,
        raw_hex: S("the actual raw data register value or per-quantity raw word paired with a printed physical value; not the whole command frame, CRC bytes or a word used only to illustrate CRC. Use hex like 0x0C80, most significant byte first. If only a register bit field is printed, shift it into its register position"),
        expected_value: N("the physical value printed for this raw value, in the unit above"),
        quote: S("the datasheet text or table row this comes from, short"),
      }),
    }),
  },
];

/** Same schema with the properties in another order, so no run is a replay of an earlier request. */
function variant(schema: Record<string, unknown>, run: number, hint = ""): Record<string, unknown> {
  const entries = Object.entries(schema.properties as Record<string, unknown>);
  if (run % 3 === 1) entries.reverse();
  if (run % 3 === 2) entries.push(...entries.splice(0, Math.ceil(entries.length / 2)));
  return { ...schema, properties: Object.fromEntries(entries), description: `Datasheet extraction, reading ${run + 1}. ${hint}`.trim() };
}

export interface KeenableCall {
  call: string;
  url?: string;
  pass?: string;
  run?: number;
  seconds: number;
  usd: number | null;
  truncated?: boolean;
  total_chars?: number;
  error?: string;
}

export interface Extraction {
  spec: Spec | null;
  /** Every URL looked at, in rank order, and what happened to it. */
  candidates: { url: string; score: number; used: boolean; error?: string; source_kind?: SourceKind | "operator_override"; selection_reason?: string }[];
  calls: KeenableCall[];
  keenable_usd: number;
  runs_per_pass: Record<string, number>;
  /** Every fact any run reported, with its source and whether two runs agreed on it. */
  facts: { key: string; status: "agreed" | "disputed"; value?: unknown; seen?: string[]; source_url: string }[];
  /** What each run returned (derived fields, not page text), for audit. */
  raw_runs: { pass: string; run: number; structured: unknown }[];
  seconds: number;
  error?: string;
}

export function rankCandidate(mpn: string, result: { url: string; title?: string }): number {
  return sourceCandidate(mpn, result).score;
}

// Keenable asks for spacing between calls; one queue for the whole process.
let lastCall = Promise.resolve();
function spaced<T>(work: () => Promise<T>, gapMs = 600): Promise<T> {
  const turn = lastCall.then(() => new Promise<void>((resolve) => setTimeout(resolve, gapMs)));
  lastCall = turn;
  return turn.then(work);
}

export interface ExtractOptions {
  datasheetUrl?: string;
  manufacturer?: string;
  log?: (line: string) => void;
}

export async function extractSpec(mpn: string, options: ExtractOptions = {}): Promise<Extraction> {
  const started = Date.now();
  const log = options.log ?? (() => {});
  const calls: KeenableCall[] = [];
  const runsPerPass: Record<string, number> = {};
  const rawRuns: Extraction["raw_runs"] = [];
  let facts: Extraction["facts"] = [];
  const finish = (spec: Spec | null, candidates: Extraction["candidates"], error?: string): Extraction => ({
    spec,
    candidates,
    calls,
    keenable_usd: Number(calls.reduce((sum, c) => sum + (c.usd ?? 0), 0).toFixed(4)),
    runs_per_pass: runsPerPass,
    facts,
    raw_runs: rawRuns,
    seconds: (Date.now() - started) / 1000,
    error,
  });

  let candidates: Extraction["candidates"] = [];
  if (options.datasheetUrl) candidates = [{ url: options.datasheetUrl, score: 1000, used: false, source_kind: "operator_override", selection_reason: "The operator supplied the source URL." }];
  else {
    const t = Date.now();
    try {
      const found = await spaced(() => search(`${mpn} ${options.manufacturer ?? ""} datasheet PDF I2C register`.replace(/\s+/g, " "), { maxResults: 10 }));
      const usage = (found as unknown as { usage?: { cost?: { amount?: number } } }).usage;
      calls.push({ call: "search", seconds: (Date.now() - t) / 1000, usd: usage?.cost?.amount ?? null });
      candidates = found.results
        .map((r) => {
          const { score, kind, reason } = sourceCandidate(mpn, r);
          return { url: r.url, score, used: false, source_kind: kind, selection_reason: reason };
        })
        .sort((a, b) => b.score - a.score);
    } catch (error) {
      calls.push({ call: "search", seconds: (Date.now() - t) / 1000, usd: null, error: String(error).slice(0, 200) });
      return finish(null, [], "datasheet search failed");
    }
  }

  async function runPass(url: string, pass: Pass, run: number, hint = ""): Promise<Facts | null> {
    const t = Date.now();
    let result: FetchResult<Record<string, unknown>> | undefined;
    let error: string | undefined;
    try {
      [result] = await spaced(() => fetchTyped([url], variant(pass.schema, run, hint), { maxChars: 400_000, timeoutMs: 240_000, retries: 1 }));
      if (result?.error) error = `${result.error.code ?? result.error.status}: ${result.error.message ?? ""}`.slice(0, 200);
      else if (!result?.structured) error = "no structured result";
    } catch (caught) {
      error = String(caught).slice(0, 200);
    }
    calls.push({
      call: "fetch", url, pass: pass.name, run, seconds: (Date.now() - t) / 1000,
      usd: result?.usage?.cost?.amount ?? null, truncated: result?.truncated, total_chars: result?.total_chars, error,
    });
    runsPerPass[pass.name] = (runsPerPass[pass.name] ?? 0) + 1;
    log(`  ${pass.name} run ${run + 1}: ${error ?? "ok"} (${((Date.now() - t) / 1000).toFixed(1)} s)`);
    if (error || !result?.structured) return null;
    rawRuns.push({ pass: pass.name, run, structured: result.structured });
    return pass.facts(result.structured);
  }

  for (const candidate of candidates.slice(0, 4)) {
    if (candidate.score < 0) continue;
    log(`datasheet candidate: ${candidate.url}`);
    // The first pass decides whether this URL is readable at all.
    const [identity, ...rest] = PASSES;
    const firstRuns = await Promise.all([runPass(candidate.url, identity, 0), runPass(candidate.url, identity, 1)]);
    if (!firstRuns.some(Boolean)) {
      candidate.error = calls.filter((c) => c.url === candidate.url).at(-1)?.error ?? "unreadable";
      continue;
    }
    candidate.used = true;
    if (candidate.selection_reason) {
      const earlierFailures = candidates.slice(0, candidates.indexOf(candidate)).filter((entry) => entry.error).length;
      if (earlierFailures) candidate.selection_reason = `${candidate.selection_reason} Selected after ${earlierFailures} higher-ranked candidate(s) could not be read.`;
      log(`datasheet source selected: ${candidate.selection_reason}`);
    }
    const restRuns = await Promise.all(rest.map((pass) => Promise.all([runPass(candidate.url, pass, 0), runPass(candidate.url, pass, 1)])));
    const perPass = [firstRuns, ...restRuns].map((runs) => runs.filter((r): r is Facts => !!r));

    // Third run for a pass whose two runs left something disputed or missing: a fact still needs two matching runs.
    const reasked = await Promise.all(
      PASSES.map(async (pass, index) => {
        const runs = perPass[index];
        const { agreed, disputed } = agree(runs);
        const missing = pass.required.some((prefix) => ![...agreed.keys()].some((key) => key.startsWith(prefix)));
        if (runs.length < 2 || disputed.length || missing) {
          const third = await runPass(candidate.url, pass, 2);
          if (third) runs.push(third);
        }
        const singles = agree(runs).disputed.filter((d) => d.seen.length === 1).map((d) => d.key);
        const hint = runs.length >= 2 ? pass.reask?.(singles) : null;
        if (!hint) return false;
        const fourth = await runPass(candidate.url, pass, 3, hint);
        if (fourth) runs.push(fourth);
        return true;
      }),
    );

    // Agreed examples cannot attach without an agreed measurement. Use the remaining read, if any,
    // to look for the printed conversion independently, not to fit the examples.
    const measurementIndex = PASSES.findIndex((pass) => pass.name === "measurements");
    const examplesIndex = PASSES.findIndex((pass) => pass.name === "examples");
    const measurementRuns = perPass[measurementIndex];
    if (!reasked[measurementIndex] && !agree(measurementRuns).agreed.size && agree(perPass[examplesIndex]).agreed.size) {
      const fourth = await runPass(candidate.url, PASSES[measurementIndex], 3,
        "Reread the printed transfer function, including worked-conversion expressions. " +
        "If the data is read directly without a command byte or register pointer, leave both source fields empty. " +
        "When a multiplicative conversion is printed, set linear to true and represent it as an exact scale using scale_numerator and scale_denominator. " +
        "Do not infer missing values or fit examples. Omit unknowns.");
      if (fourth) measurementRuns.push(fourth);
    }

    const agreement = agree(perPass[0]);
    for (const runs of perPass.slice(1)) {
      const next = agree(runs);
      for (const [key, value] of next.agreed) agreement.agreed.set(key, value);
      agreement.disputed.push(...next.disputed);
    }
    // READER=vision|both: vision models also read the pages as images and the vote decides (src/lib/reader,
    // docs/reader.md). Default READER=text: nothing is loaded and nothing changes.
    if (process.env.READER === "vision" || process.env.READER === "both") {
      const { wallAgreement } = await import("../reader/call");
      const wall = await wallAgreement(mpn, candidate.url, PASSES.map((pass) => pass.name), perPass, log);
      if (wall) Object.assign(agreement, wall);
    }
    facts = [
      ...[...agreement.agreed].map(([key, value]) => ({ key, status: "agreed" as const, value, source_url: candidate.url })),
      ...agreement.disputed.map((d) => ({ key: d.key, status: "disputed" as const, seen: d.seen, source_url: candidate.url })),
    ];
    const spec = buildSpec({ mpn, datasheet_url: candidate.url, fetched_at: new Date().toISOString() }, agreement);
    return finish(spec, candidates);
  }
  return finish(null, candidates, "no readable datasheet among the candidates");
}
