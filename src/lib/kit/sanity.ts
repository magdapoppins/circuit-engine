import { resolveAddressRow } from "./address";
import { unusedPinEvidence } from "./audited-wiring";
import type { Check } from "./checks";
import type { Circuit } from "./circuit";
import { normPin, type PinFact } from "./facts";

type PinSource = Pick<PinFact, "number" | "role"> & Partial<Pick<PinFact, "name" | "function" | "tie">> & {
  page?: number;
  may_float?: boolean;
};
type SensePair = { positive: string; negative: string; page?: number }; // pin numbers

type SanityCircuit = Circuit & {
  sense_sources?: readonly { a: string; b: string }[];
  datasheet: {
    pins?: readonly PinSource[];
    sense_pairs?: readonly SensePair[];
    temperature?: readonly { min_c: number; max_c: number; condition?: string; page?: number }[];
    supply: (Circuit["datasheet"]["supply"][number] & {
      condition?: string;
      temperature_condition?: string;
      page?: number;
    })[];
  };
};

const pageNote = (page?: number) => page !== undefined && Number.isInteger(page) && page > 0 ? ` (datasheet p.${page})` : "";
const normalized = (name: string) => name.normalize("NFKC").toUpperCase().replace(/\s/g, "");
const isNc = (name: string) => /^(?:NC|DNC|NOCONNECT|NOCONNECTION|NOTCONNECTED|DONOTCONNECT)$/.test(normalized(name).replace(/[._/\p{Pd}]/gu, ""));

function permitsFloat(description: string, name: string): boolean {
  // Recognize affirmative, self-contained permission, not a keyword inside a warning or instruction.
  const pin = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const subject = `(?:(?:the )?${pin}(?: (?:output )?pin)?|the pin|this pin|it)`;
  const whenUnused = `(?:if|when) (?:${subject} is )?(?:not used|unused|not in use)`;
  const open = "(?:open|floating|unconnected)";
  const permission = new RegExp(
    `^(?:${whenUnused},? )?(?:(?:${subject}|unused (?:analog inputs?|pins?|outputs?)) )?` +
    `(?:may|can) (?:be left ${open}|float)(?: or (?:be )?(?:tied|connected) to (?:ground|GND|VDD))?(?: ${whenUnused})?$`, "i",
  );
  const conditionalInstruction = new RegExp(`^${whenUnused}, leave ${subject} ${open}(?: or tie ${subject} to VDD using a weak pull-?up resistor)?$`, "i");
  return description.replace(/\s+/g, " ").split(/[.;]/).some((clause) => permission.test(clause.trim()) || conditionalInstruction.test(clause.trim()));
}

const signedName = (name: string) => /^(V?IN|AIN\d*)([+-])$/.exec(normalized(name).replace(/[\p{Pd}−]/gu, "-"));

export function sanityChecks(circuit: SanityCircuit, pinFacts = circuit.datasheet.pins): Check[] {
  const checks: Check[] = [];
  const { part, datasheet, mpn } = circuit;
  const model = mpn.trim().toUpperCase();
  const drawn = new Map(part.pins.map((pin) => [pin.number, pin]));
  const sources = new Map(pinFacts?.map((pin) => [pin.number, pin]));
  const pins = [...new Set([...drawn.keys(), ...sources.keys()])].map((number) => {
    const pin = drawn.get(number);
    const source = sources.get(number);
    return {
      number, net: pin?.net ?? null,
      markedOpen: pin?.no_connect,
      minimalOpen: source?.tie === undefined ? pin?.why === "left open in the minimal circuit" : source.tie === "open",
      name: source?.name ?? pin?.name ?? "",
      role: source?.role ?? pin?.role,
      function: source?.function ?? pin?.function ?? "",
      source,
    };
  });

  const openPins = pins.filter((pin) => pin.name.trim() && drawn.has(pin.number) && (pin.net === null || pin.markedOpen));
  const openStraps = openPins.length && !pins.some((pin) => pin.role === "address" && !drawn.has(pin.number)) && resolveAddressRow({
    ...circuit,
    part: { ...part, pins: pins.flatMap((pin) => pin.role && drawn.has(pin.number) ? [{ ...pin, role: pin.role }] : []) },
  });
  for (const pin of openPins) {
    // A legacy agreed minimal tie is enough for a dedicated open-drain alert output, not a
    // multifunction signal (ALERT/RDY) or an input whose mode/use is not in the pin table.
    const dedicatedAlert = pin.minimalOpen && normalized(pin.name) === "ALERT" && /^open[- ]drain alert(?: output)?\.?$/i.test(pin.function.trim());
    const auditedOpen = pin.net === null && pin.markedOpen && unusedPinEvidence({ mpn, source_url: datasheet.source_url }, pin);
    if (isNc(pin.name) || (pin.source?.may_float ?? (auditedOpen || dedicatedAlert || permitsFloat(pin.function, pin.name)))) continue;
    if (openStraps && "row" in openStraps && Object.entries(openStraps.row.straps).some(([name, level]) => level === "OPEN" && normPin(name) === normPin(pin.name))) continue;
    // ADS1115 pin table: only cite p.3 for the audited pin number/name combinations.
    const adsPage = model === "ADS1115" && (!part.package || /\b(?:DGS|DYN|VSSOP)\b/i.test(part.package)) &&
      ({ "2": "ALERT/RDY", "6": "AIN2", "7": "AIN3" } as Record<string, string>)[pin.number] === normalized(pin.name) ? 3 : undefined;
    checks.push({
      name: "datasheet permits the pin to be unconnected",
      pass: false,
      detail: `${mpn} pin ${pin.number} ${pin.name} is a datasheet signal pin but the circuit leaves it unconnected${pageNote(pin.source?.page ?? adsPage)}`,
    });
  }

  const byNumber = new Map(pins.map((pin) => [pin.number, pin]));
  const signed = new Map<string, { plus: string[]; minus: string[] }>();
  for (const pin of pins) {
    const match = signedName(pin.name);
    if (!match) continue;
    const [, stem, sign] = match;
    const group = signed.get(stem) ?? { plus: [], minus: [] };
    group[sign === "+" ? "plus" : "minus"].push(pin.number);
    signed.set(stem, group);
  }
  const pairs = [...(datasheet.sense_pairs ?? [])];
  for (const { plus, minus } of signed.values()) {
    if (plus.length === 1 && minus.length === 1 && !pairs.some((pair) => pair.positive === plus[0] && pair.negative === minus[0])) {
      pairs.push({ positive: plus[0], negative: minus[0] });
    }
  }
  for (const pair of pairs) {
    const plus = byNumber.get(pair.positive);
    const minus = byNumber.get(pair.negative);
    const a = plus?.net;
    const b = minus?.net;
    const across = (element: { a: string; b: string }) => (element.a === a && element.b === b) || (element.a === b && element.b === a);
    const problem = !a || !b ? "one or both sense nets are missing"
      : a === b ? `both pins are on ${a}`
        : !circuit.passives.some((p) => p.kind === "resistor" && Number.isFinite(p.value) && p.value > 0 && across(p)) &&
          !circuit.sense_sources?.some(across) ? `no direct positive resistor shunt or explicit source spans ${a} and ${b}` : null;
    const inaPage = model === "INA228" && pair.positive === "10" && pair.negative === "9" &&
      signedName(plus?.name ?? "")?.[0] === "IN+" && signedName(minus?.name ?? "")?.[0] === "IN-" ? 12 : undefined;
    checks.push({
      name: "differential sense pins span a shunt or source",
      pass: problem === null,
      detail: `${mpn} pin ${pair.positive} ${plus?.name ?? "(+)"} and pin ${pair.negative} ${minus?.name ?? "(-)"}: ${problem ?? `${a} and ${b} are spanned directly`}${pageNote(pair.page ?? inaPage)}.`,
    });
  }

  const voltage = circuit.mcu.rail.voltage;
  type Supply = SanityCircuit["datasheet"]["supply"][number];
  const conditionOf = (row: Supply) => [row.condition, row.temperature_condition].filter(Boolean).join("; ");
  const inRange = (row: Supply) => voltage >= row.min_v && voltage <= row.max_v;
  for (const row of datasheet.supply) {
    const conditions = conditionOf(row);
    const tmp117 = model === "TMP117" && normalized(row.pin) === "V+" && row.min_v === 1.7;
    if (!tmp117 && !conditions) continue;
    const range = `${row.min_v}–${row.max_v} V`;
    const basis = conditions ? `${range} applies under: ${conditions}`
      : `the extracted 1.7 V minimum lacks its temperature condition; the datasheet gives 1.7–5.5 V at −55 to 70 °C and 1.8–5.5 V at −55 to 150 °C`;
    const relies = inRange(row) && (tmp117 ? voltage < 1.8 : !datasheet.supply.some((other) =>
      normPin(other.pin) === normPin(row.pin) && inRange(other) && !conditionOf(other)));
    const reliance = relies ? ` The ${voltage} V rail relies on the ${tmp117 ? "lower-voltage" : "conditional"} range.` : "";
    const warning = relies || (tmp117 && !conditions) ? "Warning: " : "";
    checks.push({
      name: "conditional supply range",
      pass: true,
      detail: `${warning}${mpn} ${row.pin}: ${basis}${pageNote(row.page ?? (tmp117 ? 5 : undefined))}.${reliance}`,
    });
  }
  for (const { min_c, max_c, condition, page } of datasheet.temperature ?? []) {
    if (!condition) continue;
    checks.push({
      name: "conditional temperature range",
      pass: true,
      detail: `Warning: ${mpn} ${min_c} to ${max_c} °C applies under: ${condition}${pageNote(page)}. Check the condition before relying on this range.`,
    });
  }
  return checks;
}
