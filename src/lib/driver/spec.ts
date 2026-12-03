// Driver spec: what is read from a datasheet, and the rule that decides which of it counts.
//
// Every extraction pass runs at least twice. Each run is flattened to "facts" (key + comparable value).
// A fact is kept only when two runs give the same comparable value; everything else is listed as disputed
// and never reaches the code generator or the device model.

export type Protocol = "register_pointer" | "command";

export interface RegisterSpec {
  name: string;
  address: number;
  width_bits: number;
  access: string;
  reset_value: number | null;
  bit_fields: { name: string; msb: number; lsb: number; description: string }[];
}

export interface CommandSpec {
  name: string;
  code: number[];
  response_bytes: number;
  max_duration_ms: number | null;
}

export type Conversion =
  | { linear: true; scale_numerator: number; scale_denominator: number; offset: number }
  | { linear: false; formula: string };

export interface MeasurementSpec {
  id: string;
  quantity: string;
  unit: string;
  /** Exactly one of the two is set. */
  source: { register?: number; command?: number[] };
  byte_offset: number;
  n_bytes: number;
  lsb_first: boolean;
  field_msb: number;
  field_lsb: number;
  signed: boolean;
  conversion: Conversion;
}

export interface WorkedExample {
  measurement_id: string;
  raw: number;
  raw_hex: string;
  expected_value: number;
  unit: string;
  quote: string;
}

export interface Disputed {
  key: string;
  /** The comparable values seen, one per run that reported the fact. */
  seen: string[];
}

export interface Spec {
  mpn: string;
  manufacturer: string | null;
  datasheet_url: string;
  datasheet_revision: string | null;
  fetched_at: string;
  bus: string | null;
  i2c_addresses: number[];
  protocol: Protocol | null;
  register_width_bits: number | null;
  lsb_first: boolean | null;
  supply: { min_v: number | null; max_v: number | null };
  registers: RegisterSpec[];
  commands: CommandSpec[];
  timings: { power_up_ms: number | null; conversion_time_ms: number | null };
  /** Register writes needed after power-up before data is valid. null = the runs did not agree. */
  start_writes: { register: number; mask: number; value: number; purpose: string }[] | null;
  /** null = no CRC or not agreed (see crc_known). */
  crc: { polynomial: number; init: number; xor_out: number } | null;
  crc_known: boolean;
  measurements: MeasurementSpec[];
  worked_examples: WorkedExample[];
  facts: { agreed: number; disputed: number };
  disputed: Disputed[];
  /** Every fact above comes from this one document; kept per fact in facts.json. */
  source_url: string;
}

export interface Fact {
  key: string;
  /** Two runs agree on a fact when these strings are equal. */
  cmp: string;
  value: unknown;
}

export type Facts = Map<string, Fact>;

// ---------- parsing helpers ----------

export function parseHex(input: unknown): number | null {
  if (typeof input === "number") return Number.isInteger(input) && input >= 0 ? input : null;
  if (typeof input !== "string") return null;
  let text = input.trim().toLowerCase().replace(/[\s_]/g, "");
  if (!text) return null;
  if (/^0b[01]+$/.test(text)) return parseInt(text.slice(2), 2);
  if (/^[01]{8,}b$/.test(text)) return parseInt(text.slice(0, -1), 2);
  if (text.endsWith("h")) text = text.slice(0, -1);
  if (text.startsWith("0x")) text = text.slice(2);
  if (!/^[0-9a-f]{1,12}$/.test(text)) return null;
  return parseInt(text, 16);
}

/** "0x2400", "24 00", "0x24 0x00" -> [0x24, 0x00]; "" -> []. */
export function parseBytes(input: unknown): number[] | null {
  if (typeof input !== "string") return null;
  const text = input.toLowerCase().replace(/0x/g, "").replace(/[\s,_h]/g, "");
  if (text === "" || text === "none") return [];
  if (!/^[0-9a-f]+$/.test(text)) return null;
  const even = text.length % 2 ? `0${text}` : text;
  return even.match(/../g)!.map((pair) => parseInt(pair, 16));
}

export const hex = (value: number, digits = 2) => `0x${value.toString(16).toUpperCase().padStart(digits, "0")}`;
export const bytesHex = (bytes: number[]) => bytes.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("");

const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);
const int = (value: unknown): number | null => (typeof value === "number" && Number.isInteger(value) ? value : null);
const str = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
const quantityKey = (value: unknown) => str(value).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === "object") : [];
/** Numbers are compared at 4 significant digits. */
const sig = (value: number) => String(Number(value.toPrecision(4)));

/** Units come out of PDFs with mangled degree signs ("vC", "\x80C"): compare letters only. */
export function normUnit(unit: string): string {
  const u = unit.replace(/μ|µ/g, "u").replace(/[^\x20-\x7e]/g, "").toLowerCase().replace(/[^a-z0-9%/]/g, "").replace(/^deg(rees?)?/, "");
  if (["c", "celsius", "vc", "oc"].includes(u)) return "c";
  if (["%", "%rh", "rh", "percent"].includes(u)) return "%rh";
  if (["lx", "lux"].includes(u)) return "lx";
  return u;
}

/** "mv" -> [1e-3, "v"]. Only SI prefixes on a few base units; anything else is taken as it stands. */
export function unitScale(unit: string): [number, string] {
  const u = normUnit(unit);
  const bases = ["v", "a", "w", "t", "g", "pa", "lx", "hz", "bar", "ohm"];
  const prefixes: Record<string, number> = { n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3 };
  if (bases.includes(u)) return [1, u];
  if (u.length > 1 && u[0] in prefixes && bases.includes(u.slice(1))) return [prefixes[u[0]], u.slice(1)];
  return [1, u];
}

const normFormula = (formula: string) =>
  formula.toLowerCase().replace(/\s/g, "").replace(/[×·]/g, "*").replace(/\*\*/g, "^").replace(/[()]/g, "");

function sourceKey(item: Record<string, unknown>): string | null {
  const command = parseBytes(item.command_code_hex);
  if (command && command.length) return `cmd${bytesHex(command)}`;
  const register = parseHex(item.register_address_hex);
  if (register !== null) return `reg${hex(register)}`;
  if (command) return "cmd"; // a read with no command bytes
  return null;
}

// ---------- one fact list per pass ----------

function put(facts: Facts, key: string, cmp: string, value: unknown) {
  if (!facts.has(key)) facts.set(key, { key, cmp, value });
}

export function identityFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  const maker = str(raw.manufacturer);
  if (maker) put(facts, "manufacturer", maker.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 5), maker);
  const bus = str(raw.bus);
  if (bus) put(facts, "bus", /i\W?2\W?c|iic|smbus|two.wire/i.test(bus) ? "I2C" : bus.toLowerCase(), /i\W?2\W?c|iic|smbus|two.wire/i.test(bus) ? "I2C" : bus);
  const addresses = (Array.isArray(raw.i2c_addresses_hex) ? raw.i2c_addresses_hex : [])
    .map(parseHex)
    .filter((a): a is number => a !== null && a > 0x02 && a <= 0x7f);
  for (const address of addresses) put(facts, `addr:${hex(address)}`, "present", address);
  if (addresses.length) put(facts, "addr_default", hex(addresses[0]), addresses[0]);
  const width = int(raw.register_width_bits);
  if (width === 8 || width === 16 || width === 24 || width === 32) put(facts, "register_width_bits", String(width), width);
  if (typeof raw.multi_byte_lsb_first === "boolean") put(facts, "lsb_first", String(raw.multi_byte_lsb_first), raw.multi_byte_lsb_first);
  const min = num(raw.supply_min_v);
  const max = num(raw.supply_max_v);
  if (min !== null) put(facts, "supply_min_v", sig(min), min);
  if (max !== null) put(facts, "supply_max_v", sig(max), max);
  const revision = str(raw.datasheet_revision);
  if (revision) put(facts, "datasheet_revision", revision.toLowerCase().replace(/[^a-z0-9]/g, ""), revision);
  return facts;
}

export function mapFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  for (const reg of list(raw.registers)) {
    const address = parseHex(reg.address_hex);
    const width = int(reg.width_bits);
    if (address === null || address > 0xff || !width || width % 8 || width > 32) continue;
    const base = `reg:${hex(address)}`;
    put(facts, base, String(width), { name: str(reg.name), address, width_bits: width, access: str(reg.access).toUpperCase() });
    const reset = parseHex(reg.reset_value_hex);
    if (reset !== null && reset < 2 ** width) put(facts, `${base}:reset`, hex(reset), reset);
    for (const field of list(reg.bit_fields)) {
      const msb = int(field.msb);
      const lsb = int(field.lsb);
      if (msb === null || lsb === null || lsb < 0 || msb < lsb || msb >= width) continue;
      put(facts, `${base}:bits:${msb}:${lsb}`, "present", { name: str(field.name), msb, lsb, description: str(field.description) });
    }
  }
  for (const command of list(raw.commands)) {
    const code = parseBytes(command.code_hex);
    const response = int(command.response_bytes);
    if (!code || code.length > 4 || response === null || response < 0 || response > 64) continue;
    const base = `cmd:${bytesHex(code)}`;
    put(facts, base, String(response), { name: str(command.name), code, response_bytes: response });
    const duration = num(command.max_duration_ms);
    if (duration !== null && duration >= 0) put(facts, `${base}:duration`, sig(duration), duration);
  }
  return facts;
}

export function operationFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  const powerUp = num(raw.power_up_ms);
  if (powerUp !== null && powerUp >= 0) put(facts, "power_up_ms", sig(powerUp), powerUp);
  const conversion = num(raw.conversion_time_ms);
  if (conversion !== null && conversion >= 0) put(facts, "conversion_time_ms", sig(conversion), conversion);
  if (Array.isArray(raw.start_writes)) {
    const writes = list(raw.start_writes)
      .map((w) => ({ register: parseHex(w.register_address_hex), mask: parseHex(w.mask_hex), value: parseHex(w.value_hex), purpose: str(w.purpose) }))
      .filter((w) => w.register !== null && w.mask !== null && w.value !== null && w.mask !== 0);
    if (!writes.length) put(facts, "start:none", "present", true);
    for (const w of writes) put(facts, `start:${hex(w.register!)}:${hex(w.mask!)}:${hex(w.value! & w.mask!)}`, "present", { ...w, value: w.value! & w.mask! });
  }
  const crc = raw.crc as Record<string, unknown> | undefined;
  if (crc && typeof crc.present === "boolean") {
    if (!crc.present) put(facts, "crc", "none", null);
    else {
      const polynomial = parseHex(crc.polynomial_hex);
      const init = parseHex(crc.init_hex);
      const xorOut = parseHex(crc.xor_out_hex) ?? 0;
      if (polynomial !== null && init !== null && polynomial <= 0xff)
        put(facts, "crc", `${hex(polynomial)}:${hex(init)}:${hex(xorOut)}`, { polynomial, init, xor_out: xorOut });
    }
  }
  return facts;
}

export function measurementFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  for (const m of list(raw.measurements)) {
    const source = sourceKey(m);
    const nBytes = int(m.n_bytes);
    const offset = int(m.byte_offset) ?? 0;
    if (!source || !nBytes || nBytes < 1 || nBytes > 6) continue;
    const msb = int(m.field_msb) ?? nBytes * 8 - 1;
    const lsb = int(m.field_lsb) ?? 0;
    if (lsb < 0 || msb < lsb || msb >= nBytes * 8) continue;
    const signed = m.signed === true;
    const lsbFirst = nBytes > 1 && m.lsb_first === true;
    let conversion: Conversion;
    let conversionCmp: string;
    const numerator = num(m.scale_numerator);
    const denominator = num(m.scale_denominator) ?? 1;
    if (m.linear === true && numerator !== null && denominator !== 0) {
      const offsetValue = num(m.offset) ?? 0;
      conversion = { linear: true, scale_numerator: numerator, scale_denominator: denominator, offset: offsetValue };
      conversionCmp = `lin:${sig(numerator / denominator)}:${sig(offsetValue)}`;
    } else {
      const formula = str(m.formula);
      if (!formula) continue;
      conversion = { linear: false, formula };
      conversionCmp = `f:${normFormula(formula)}`;
    }
    const unit = str(m.unit);
    const command = parseBytes(m.command_code_hex);
    const value = {
      quantity: quantityKey(m.quantity) || "value",
      unit,
      source: source.startsWith("cmd") ? { command: command ?? [] } : { register: parseHex(m.register_address_hex)! },
      byte_offset: offset,
      n_bytes: nBytes,
      lsb_first: lsbFirst,
      field_msb: msb,
      field_lsb: lsb,
      signed,
      conversion,
    };
    put(facts, `meas:${source}@${offset}`, [nBytes, lsbFirst, msb, lsb, signed, `unit:${normUnit(unit)}`, conversionCmp].join("|"), value);
  }
  return facts;
}

// A standalone CRC equation is about frame integrity, not the physical value of its input word.
const checksumLabel = /^(?:crc(?:_?\d+)?|check_?sum|cyclic_redundancy_check)(?:_(?:byte|bytes|calculation|checksum|only|output|result|value))?$/;
const checksumEquation = /^(?:examples?\s*:?\s*)?(?:crc(?:[- ]?\d+)?|check\s*sum)\s*\(\s*(?:0x)?[0-9a-f]+\s*\)\s*=\s*(?:0x[0-9a-f]+|\d+)\s*\.?$/i;

export function exampleFacts(raw: Record<string, unknown>): Facts {
  const facts: Facts = new Map();
  for (const e of list(raw.worked_examples)) {
    const quantity = quantityKey(e.quantity);
    const unit = str(e.unit);
    const quote = str(e.quote);
    if (checksumLabel.test(quantity) || checksumLabel.test(quantityKey(unit)) || checksumEquation.test(quote)) continue;
    const source = sourceKey(e);
    const rawBytes = parseBytes(e.raw_hex);
    const expected = num(e.expected_value);
    if (!source || !rawBytes || !rawBytes.length || rawBytes.length > 6 || expected === null) continue;
    const rawValue = rawBytes.reduce((acc, b) => acc * 256 + b, 0);
    // The fact is "this raw word at this source stands for this value"; quantity and unit only help attach it.
    put(facts, `ex:${source}|${hex(rawValue, 4)}|${sig(expected)}`, "present", {
      quantity,
      source,
      unit,
      raw: rawValue,
      raw_bytes: rawBytes.length,
      expected_value: expected,
      quote: quote.slice(0, 200),
    });
  }
  return facts;
}

// ---------- agreement ----------

export interface Agreement {
  agreed: Map<string, unknown>;
  disputed: Disputed[];
}

/** A fact is agreed when at least two runs report the same comparable value for its key. */
export function agree(runs: Facts[]): Agreement {
  const agreed = new Map<string, unknown>();
  const disputed: Disputed[] = [];
  const keys = new Set(runs.flatMap((run) => [...run.keys()]));
  for (const key of keys) {
    const seen = runs.map((run) => run.get(key)).filter((fact): fact is Fact => !!fact);
    const winner = seen.find((fact) => seen.filter((other) => other.cmp === fact.cmp).length >= 2);
    if (winner) agreed.set(key, winner.value);
    else disputed.push({ key, seen: seen.map((fact) => fact.cmp) });
  }
  return { agreed, disputed };
}

// ---------- spec from agreed facts ----------

export function buildSpec(
  meta: { mpn: string; datasheet_url: string; fetched_at: string },
  agreement: Agreement,
): Spec {
  const { agreed } = agreement;
  const disputed = [...agreement.disputed];
  const get = <T>(key: string): T | null => (agreed.has(key) ? (agreed.get(key) as T) : null);
  const withPrefix = (prefix: string) => [...agreed.entries()].filter(([key]) => key.startsWith(prefix));

  const addresses = withPrefix("addr:").map(([, value]) => value as number).sort((a, b) => a - b);
  const preferred = get<number>("addr_default");
  if (preferred !== null && addresses.includes(preferred)) addresses.unshift(...addresses.splice(addresses.indexOf(preferred), 1));

  const registers: RegisterSpec[] = withPrefix("reg:")
    .filter(([key]) => key.split(":").length === 2)
    .map(([key, value]) => {
      const reg = value as Omit<RegisterSpec, "reset_value" | "bit_fields">;
      return {
        ...reg,
        reset_value: get<number>(`${key}:reset`),
        bit_fields: withPrefix(`${key}:bits:`)
          .map(([, field]) => field as RegisterSpec["bit_fields"][number])
          .sort((a, b) => b.msb - a.msb),
      };
    })
    .sort((a, b) => a.address - b.address);

  const commands: CommandSpec[] = withPrefix("cmd:")
    .filter(([key]) => key.split(":").length === 2)
    .map(([key, value]) => ({ ...(value as Omit<CommandSpec, "max_duration_ms">), max_duration_ms: get<number>(`${key}:duration`) }));

  const startFacts = withPrefix("start:").filter(([key]) => key !== "start:none");
  const startDisputed = disputed.some((d) => d.key.startsWith("start:"));
  const start_writes =
    startFacts.length || agreed.has("start:none")
      ? startDisputed && !startFacts.length
        ? null
        : startFacts.map(([, value]) => value as { register: number; mask: number; value: number; purpose: string })
      : null;

  // The protocol follows from what was agreed: where the measurements are read from, else what the map holds.
  const allMeasurements = withPrefix("meas:").map(([key, value]) => ({ key, m: value as Omit<MeasurementSpec, "id"> }));
  const fromCommand = allMeasurements.some(({ m }) => m.source.command?.length);
  const fromRegister = allMeasurements.some(({ m }) => m.source.register !== undefined);
  const protocol: Protocol | null =
    fromCommand !== fromRegister ? (fromCommand ? "command" : "register_pointer")
    : commands.length && !registers.length ? "command"
    : registers.length && !commands.length ? "register_pointer"
    : null;

  const usedIds = new Set<string>();
  const measurements: (MeasurementSpec & { key: string })[] = [];
  for (const { key, m } of allMeasurements) {
    const isCommand = m.source.command !== undefined;
    if (protocol && isCommand !== (protocol === "command")) {
      disputed.push({ key, seen: [`agreed, but it names a ${isCommand ? "command" : "register"} on a ${protocol} device`] });
      agreed.delete(key);
      continue;
    }
    let id = m.quantity;
    for (let n = 2; usedIds.has(id); n++) id = `${m.quantity}_${n}`;
    usedIds.add(id);
    measurements.push({ ...m, id, key: key.slice(5).split("@")[0] });
  }

  const worked_examples: WorkedExample[] = [];
  for (const [key, value] of withPrefix("ex:")) {
    const e = value as { source: string; quantity: string; unit: string; raw: number; raw_bytes: number; expected_value: number; quote: string };
    // An example belongs to the measurement read from the same register or command; a blank source matches any.
    let candidates = measurements.filter(
      (m) => m.key === e.source || e.source === "cmd" || (m.key === "cmd" && e.source.startsWith("cmd")),
    );
    if (candidates.length > 1) {
      const byQuantity = candidates.filter((m) => m.quantity === e.quantity);
      candidates = byQuantity.length ? byQuantity : candidates.filter((m) => normUnit(m.unit) === normUnit(e.unit));
    }
    const target = candidates.length === 1 ? candidates[0] : null;
    if (!target || e.raw >= 2 ** (8 * target.n_bytes)) {
      disputed.push({ key, seen: [target ? "agreed, but wider than the measurement's raw word" : "agreed, but no single agreed measurement to attach it to"] });
      agreed.delete(key);
      continue;
    }
    // The example may be printed in mV where the measurement is in V: same base unit, other prefix.
    const [exampleScale, exampleBase] = unitScale(e.unit);
    const [targetScale, targetBase] = unitScale(target.unit);
    const factor = exampleBase === targetBase ? exampleScale / targetScale : 1;
    worked_examples.push({
      measurement_id: target.id,
      raw: e.raw,
      raw_hex: hex(e.raw, target.n_bytes * 2),
      expected_value: factor === 1 ? e.expected_value : Number((e.expected_value * factor).toPrecision(12)),
      unit: target.unit,
      quote: e.quote,
    });
  }

  const crcValue = get<{ polynomial: number; init: number; xor_out: number }>("crc");
  return {
    mpn: meta.mpn,
    manufacturer: get<string>("manufacturer"),
    datasheet_url: meta.datasheet_url,
    datasheet_revision: get<string>("datasheet_revision"),
    fetched_at: meta.fetched_at,
    bus: get<string>("bus"),
    i2c_addresses: addresses,
    protocol,
    register_width_bits: get<number>("register_width_bits"),
    lsb_first: get<boolean>("lsb_first"),
    supply: { min_v: get<number>("supply_min_v"), max_v: get<number>("supply_max_v") },
    registers,
    commands,
    timings: { power_up_ms: get<number>("power_up_ms"), conversion_time_ms: get<number>("conversion_time_ms") },
    start_writes,
    crc: crcValue,
    crc_known: agreed.has("crc"),
    measurements: measurements.map((entry) => {
      const { key, ...m } = entry;
      void key;
      return m;
    }),
    worked_examples: worked_examples.sort((a, b) => a.measurement_id.localeCompare(b.measurement_id) || a.raw - b.raw),
    facts: { agreed: agreed.size, disputed: disputed.length },
    disputed,
    source_url: meta.datasheet_url,
  };
}
