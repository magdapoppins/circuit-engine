// Flattens a stored kit's two readings (driver spec, circuit facts) into the library's fact rows, each with its
// source and how it was agreed. Pure: no file or network access.
import type { Spec } from "../driver/spec";
import type { CircuitFacts } from "../kit/facts";
import type { Agreement, FactGroup, FactSource, PartFact } from "./types";

const hex = (value: number, digits = 2) => `0x${value.toString(16).toUpperCase().padStart(digits, "0")}`;
const num = (value: number) => String(Number(value.toPrecision(6)));

const SI: [number, string][] = [[1e6, "M"], [1e3, "k"], [1, ""], [1e-3, "m"], [1e-6, "µ"], [1e-9, "n"], [1e-12, "p"]];
function si(value: number, unit: string): string {
  const [scale, prefix] = SI.find(([s]) => Math.abs(value) >= s) ?? SI[SI.length - 1];
  return `${num(value / scale)} ${prefix}${unit}`;
}

/** Units come out of PDFs as "C" or with a mangled degree sign; show temperatures as °C. */
export const showUnit = (unit: string | null | undefined): string | null => {
  const u = (unit ?? "").trim();
  if (!u) return null;
  return /^(°\s?c|c|deg\s?c|celsius)$/i.test(u) ? "°C" : u;
};

export interface GateHint {
  /** The last gate run reproduced the datasheet's printed examples. */
  examples_passed: boolean;
  passed: number;
  total: number;
  results?: { index: number; measurement: string; raw: string; pass: boolean }[];
}

/** Fact keys a correction can be put to a sandboxed run for (see proposals.ts applyCorrection). */
export const isCorrectableKey = (key: string) => /^(meas:[^:]+:(scale|offset)|example:\d+|supply:(min|max)|timing:(conversion|power_up)|address:\d+|circuit:pullup_ohm)$/.test(key);

export function flattenFacts(spec: Spec | null, circuit: CircuitFacts | null, gate: GateHint | null = null): PartFact[] {
  const facts: PartFact[] = [];
  const source = (url: string | null | undefined, fetched: string | null | undefined, section: string | null = null): FactSource => ({
    url: url ?? null, page: null, section, revision: spec?.datasheet_revision ?? null, fetched_at: fetched ?? null,
  });
  const specSource = (section: string | null = null) => source(spec?.source_url ?? spec?.datasheet_url, spec?.fetched_at, section);
  const circuitSource = () => source(circuit?.source_url, circuit?.fetched_at);
  const add = (group: FactGroup, key: string, label: string, value: string, unit: string | null, src: FactSource, agreed: Agreement = "votes", detail = "two readings of the datasheet agree", seen?: string[]) =>
    facts.push({ key, group, label, value, unit, source: src, agreed, agreed_detail: detail, ...(seen ? { seen } : {}), correctable: isCorrectableKey(key) });
  const exercised = new Set<number>();
  if (gate?.examples_passed && spec) {
    if (gate.results) {
      for (const result of gate.results) {
        const example = spec.worked_examples[result.index];
        if (result.pass && example?.measurement_id === result.measurement && example.raw_hex.toLowerCase() === result.raw.toLowerCase()) exercised.add(result.index);
      }
    } else if (gate.passed === gate.total && gate.total === spec.worked_examples.length) {
      spec.worked_examples.forEach((_, index) => exercised.add(index));
    }
  }
  const exercisedMeasurements = new Set([...exercised].map((index) => spec?.worked_examples[index]?.measurement_id));

  if (spec) {
    if (spec.bus) add("bus", "bus", "Bus", spec.bus, null, specSource());
    if (spec.i2c_addresses.length) add("bus", "addresses", "I2C addresses", spec.i2c_addresses.length > 8 ? `${spec.i2c_addresses.slice(0, 8).map((a) => hex(a)).join(", ")} … (${spec.i2c_addresses.length} in all)` : spec.i2c_addresses.map((a) => hex(a)).join(", "), null, specSource());
    if (spec.protocol) add("bus", "protocol", "Protocol", spec.protocol === "register_pointer" ? "register pointer" : "command", null, specSource());
    if (spec.register_width_bits) add("bus", "register_width", "Register width", String(spec.register_width_bits), "bit", specSource());
    if (spec.lsb_first !== null) add("bus", "byte_order", "Byte order", spec.lsb_first ? "LSB first" : "MSB first", null, specSource());
    if (spec.crc) add("bus", "crc", "CRC-8", `polynomial ${hex(spec.crc.polynomial)}, init ${hex(spec.crc.init)}, xor out ${hex(spec.crc.xor_out)}`, null, specSource());
    if (spec.supply.min_v !== null) add("supply", "supply:min", "Supply, minimum", num(spec.supply.min_v), "V", specSource());
    if (spec.supply.max_v !== null) add("supply", "supply:max", "Supply, maximum", num(spec.supply.max_v), "V", specSource());
    if (spec.timings.power_up_ms !== null) add("timing", "timing:power_up", "Power-up time", num(spec.timings.power_up_ms), "ms", specSource());
    if (spec.timings.conversion_time_ms !== null) add("timing", "timing:conversion", "Conversion time", num(spec.timings.conversion_time_ms), "ms", specSource());
    for (const m of spec.measurements) {
      const unit = showUnit(m.unit);
      const where = m.source.register !== undefined ? `register ${hex(m.source.register)}` : m.source.command ? `command ${m.source.command.map((b) => hex(b)).join(" ")}` : "";
      add("measurement", `meas:${m.id}:where`, `${m.id}: read from`, `${where}, ${m.n_bytes} byte(s), bits ${m.field_msb}..${m.field_lsb}, ${m.signed ? "signed" : "unsigned"}`, null, specSource());
      if (m.conversion.linear) {
        const scale = m.conversion.scale_numerator / m.conversion.scale_denominator;
        const settled = exercisedMeasurements.has(m.id) ? "two readings agree; the run reproduced the recorded worked examples for this conversion" : null;
        add("measurement", `meas:${m.id}:scale`, `${m.id}: scale per count`, num(scale), unit, specSource(), settled ? "settled by run" : "votes", settled ?? undefined);
        add("measurement", `meas:${m.id}:offset`, `${m.id}: offset`, num(m.conversion.offset), unit, specSource(), settled ? "settled by run" : "votes", settled ?? undefined);
      } else add("measurement", `meas:${m.id}:formula`, `${m.id}: formula`, m.conversion.formula, unit, specSource());
    }
    spec.worked_examples.forEach((e, i) =>
      add("examples", `example:${i}`, `Printed example: ${e.measurement_id} ${e.raw_hex}`, num(e.expected_value), showUnit(e.unit), specSource(`worked example for ${e.measurement_id}, raw ${e.raw_hex}`),
        exercised.has(i) ? "settled by run" : "votes", exercised.has(i) ? "two readings agree; the driver reproduced this example in the run" : undefined));
    for (const r of spec.registers) add("registers", `reg:${hex(r.address)}`, `Register ${hex(r.address)} ${r.name}`, `${r.width_bits} bit, ${r.access}${r.reset_value !== null ? `, reset ${hex(r.reset_value, r.width_bits / 4)}` : ""}`, null, specSource());
    for (const c of spec.commands) add("commands", `cmd:${c.code.map((b) => b.toString(16)).join("")}`, `Command ${c.name}`, `${c.code.map((b) => hex(b)).join(" ")}, ${c.response_bytes} byte(s) back${c.max_duration_ms !== null ? `, up to ${num(c.max_duration_ms)} ms` : ""}`, null, specSource());
    for (const d of spec.disputed) add("disputed", `disputed:driver:${d.key}`, d.key, d.seen.join(" | "), null, specSource(), "disputed", `the readings differ (${d.seen.length} values); not used by the driver or the sensor model`, d.seen);
  }
  if (circuit) {
    if (circuit.package) add("circuit", "circuit:package", "Package", circuit.package, null, circuitSource());
    for (const s of circuit.supply) add("circuit", `circuit:supply:${s.pin}`, `Supply pin ${s.pin}`, `${num(s.min_v)} to ${num(s.max_v)} V${s.abs_max_v !== null ? ` (absolute maximum ${num(s.abs_max_v)} V)` : ""}`, null, circuitSource());
    if (circuit.pullups_required !== null) add("circuit", "circuit:pullups_required", "Pull-ups on SDA and SCL", circuit.pullups_required ? "required" : "not required", null, circuitSource());
    if (circuit.pullup_ohm !== null) add("circuit", "circuit:pullup_ohm", "Pull-up value", String(circuit.pullup_ohm), "Ω", circuitSource());
    for (const d of circuit.decoupling) add("circuit", `circuit:decoupling:${d.pin}`, `Decoupling on ${d.pin}`, si(d.farad, "F"), null, circuitSource());
    circuit.address_table.slice(0, 16).forEach((row, i) => {
      const straps = Object.entries(row.straps).map(([pin, level]) => `${pin} = ${level}`).join(", ");
      add("circuit", `address:${i}`, `Address when ${straps || (row.variant ? `variant ${row.variant}` : "fixed")}`, hex(row.address), null, circuitSource());
    });
    if (circuit.address_table.length > 16) add("circuit", "address:more", "Further address rows", `${circuit.address_table.length - 16} more rows in the stored kit`, null, circuitSource());
    for (const p of circuit.pins) add("pins", `pin:${p.number}`, `Pin ${p.number} ${p.name}`, `${p.role.replace(/_/g, " ")}${p.function ? `: ${p.function}` : ""}`, null, circuitSource());
    for (const d of circuit.disputed) add("disputed", `disputed:circuit:${d.key}`, d.key, d.seen.join(" | "), null, circuitSource(), "disputed", `the readings differ (${d.seen.length} values); not used by the circuit`, d.seen);
  }
  return facts;
}

const CATEGORIES: [RegExp, string][] = [
  [/temp/, "temperature"], [/humid/, "humidity"], [/press/, "pressure"], [/accel|angular|gyro|magnet/, "motion"],
  [/illum|light|lux|als/, "light"], [/co2|gas|voc/, "gas"], [/volt|current|power|shunt/, "power monitor"], [/dist|range/, "distance"],
];

/** What the part measures (distinct quantities, in words) and one category for the catalogue filter. */
export function measuresOf(spec: Spec | null): { measures: string[]; category: string } {
  const measures = [...new Set((spec?.measurements ?? []).map((m) => m.quantity.replace(/_[xyz]$/, "").replace(/_/g, " ")))];
  if (!measures.length) return { measures, category: "not read" };
  // A humidity or gas sensor also reports temperature: the more specific quantity names the category.
  const joined = measures.join(" ");
  const order = ["gas", "pressure", "humidity", "motion", "light", "power monitor", "distance", "temperature"];
  const hits = CATEGORIES.filter(([pattern]) => pattern.test(joined)).map(([, name]) => name);
  return { measures, category: order.find((name) => hits.includes(name)) ?? "other sensor" };
}
