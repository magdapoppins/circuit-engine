// Figure fallback for circuit facts. The text readings (facts.ts) cannot see a value that is printed only inside
// the application circuit drawing. When, and only when, they left a decoupling value or the pull-up value empty,
// the page reader (src/lib/reader) looks at the pages the datasheet's application sections are on and reads the
// labels in the figure. Same voting rule as the reading wall: K readings per model, a value needs two supporters,
// more than half of the readings that answered, and no rival with two. A value taken this way carries its source,
// "figure on page N (image reading)". Nothing the text readings agreed on is ever replaced.
//
// Off by default: FIGURE_READER=on switches it on (endpoint and models: the READER_* variables, docs/reader.md).
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Facts } from "../driver/spec";
import { backendsFor, limiter, readerConfig, type ReaderConfig } from "../reader/backend";
import { downloadPdf, pageTexts, readerRoot, renderPages, scorePage } from "../reader/pages";
import type { ChosenPage, Usage, VisionBackend } from "../reader/types";
import { vote, type Reading } from "../reader/vote";
import { decouplingFacts, normPin, type CircuitFacts } from "./facts";

type Env = Record<string, string | undefined>;

export const figureReaderOn = (env: Env = process.env) => /^(1|on|true|yes)$/i.test(env.FIGURE_READER?.trim() ?? "");

export interface FigureFact {
  kind: "decoupling" | "pullup";
  /** Supply pin (pin-table name) for a decoupling value. */
  pin: string | null;
  /** Farad or ohm. */
  value: number;
  page: number | null;
  /** "figure on page N (image reading)". */
  source: string;
  votes: { for: number; of: number };
}

export interface FigureRecord {
  /** What the text readings left empty and the reader was asked for. */
  asked: ("decoupling" | "pullup")[];
  pages: number[];
  provider: string;
  models: string[];
  readings: number;
  failed_readings: number;
  facts: FigureFact[];
  /** Asked for, read, and not agreed (or agreed "not printed"): left empty, never guessed. */
  unsettled: { fact: string; pin?: string; seen: string[] }[];
  tokens: { prompt: number; completion: number };
  estimated_usd: number;
  seconds: number;
  /** Why nothing was read, when nothing was. */
  skipped?: string;
}

/** What the text readings left empty. Only these kinds are ever asked of the figure. */
export function missingKinds(facts: CircuitFacts): { decoupling: string[]; pullup: boolean } {
  const have = new Set(facts.decoupling.map((cap) => normPin(cap.pin)));
  return {
    decoupling: facts.pins.filter((pin) => pin.role === "supply" && !have.has(normPin(pin.name))).map((pin) => pin.name),
    pullup: facts.pullups_required !== false && facts.pullup_ohm === null,
  };
}

const APPLICATION = /typical application|application (circuit|information|example|schematic)s?|typical (connection|circuit|operating circuit)|reference (design|circuit)/i;

/** The pages the datasheet's application sections are on: 1-based numbers, strongest first, at most `max`. */
export function applicationPages(texts: string[], max = 3): number[] {
  return texts
    .map((text, index) => ({ n: index + 1, score: APPLICATION.test(text) ? scorePage(text).application : 0 }))
    .filter((page) => page.score >= 8)
    .sort((a, b) => b.score - a.score || a.n - b.n)
    .slice(0, max)
    .map((page) => page.n);
}

// How schematic labels are printed, not what any part needs: said the same way to every reading.
const LABELS =
  " A capacitor drawn between the supply rail and ground counts for every supply pin wired to that rail. A label beside the capacitor symbol is its value, in whatever form it is printed (100nF, 0.1uF, C100n = 100 nF, 1u = 1 uF). A resistor labelled only with a name (Rp) has no printed value unless the text on these pages gives one. Report a value only when it is printed on these pages.";

const WORDINGS = [
  "These datasheet pages hold the part's typical application circuit. Read the component labels drawn in the schematic figure: the decoupling (bypass) capacitor value at each supply pin, and the pull-up resistor value on SDA / SCL.",
  "Look at the application schematic on these pages. Report, as labelled in the drawing or stated beside it, the bypass capacitor at each supply pin and the I2C pull-up resistor value.",
  "You are copying the typical application circuit from these pages. For each supply pin give the capacitor drawn from it to ground with its printed value, and give the printed value of the SDA / SCL pull-up resistors.",
];

function figureSchema(supplyPins: string[], pullup: boolean, reading: number): Record<string, unknown> {
  const properties: [string, unknown][] = [
    ["decoupling", {
      type: "array",
      description: `one entry per supply pin (${supplyPins.join(", ")}): the capacitor between that pin and ground, as labelled in the application circuit figure or stated in the text of these pages`,
      items: {
        type: "object",
        properties: {
          supply_pin_name: { type: "string", description: `supply pin name, one of: ${supplyPins.join(", ")}` },
          stated: { type: "boolean", description: "true only if these pages print a capacitor value for this pin" },
          value: { type: "string", description: "capacitor value with unit exactly as printed, e.g. 100nF or 0.1uF; empty string if not printed" },
          page: { type: "integer", description: "page number (as given with the images) the value is printed on; 0 if not printed" },
          where: { type: "string", description: "short pointer such as 'Figure 8, capacitor at VDD'; a pointer, never a quotation" },
        },
        required: ["supply_pin_name", "stated", "value", "page", "where"],
      },
    }],
    ["i2c_pullup_ohm", { type: "number", description: "pull-up resistor value in ohms printed for SDA / SCL on these pages (figure label or text); 0 if these pages print none" }],
    ["pullup_page", { type: "integer", description: "page number the pull-up value is printed on; 0 if not printed" }],
  ];
  const requested = properties.filter(([name]) => name === "decoupling" ? supplyPins.length > 0 : pullup);
  if (reading % 2 === 1) requested.reverse();
  return { type: "object", properties: Object.fromEntries(requested), required: requested.map(([name]) => name) };
}

const sig = (value: number) => String(Number(value.toPrecision(3)));

/** One reading's answer -> comparable facts (the text pipeline's own flattening for capacitors) and where each was read. */
export function figureFacts(raw: Record<string, unknown>, shown: number[]): { facts: Facts; where: Map<string, { page: number; pointer: string }> } {
  const facts = decouplingFacts(raw);
  const where = new Map<string, { page: number; pointer: string }>();
  for (const cap of Array.isArray(raw.decoupling) ? raw.decoupling : []) {
    if (!cap || typeof cap !== "object") continue;
    const { supply_pin_name: name, page, where: pointer } = cap as Record<string, unknown>;
    const key = `decap:${normPin(typeof name === "string" ? name : "")}`;
    if (typeof page === "number" && shown.includes(page) && facts.get(key)?.value && !where.has(key)) where.set(key, { page, pointer: typeof pointer === "string" ? pointer.slice(0, 80) : "" });
  }
  const ohm = raw.i2c_pullup_ohm;
  if (typeof ohm === "number" && Number.isFinite(ohm)) {
    if (ohm >= 100 && ohm <= 1e6) {
      facts.set("pullup_ohm", { key: "pullup_ohm", cmp: sig(ohm), value: ohm });
      if (typeof raw.pullup_page === "number" && shown.includes(raw.pullup_page)) where.set("pullup_ohm", { page: raw.pullup_page, pointer: "" });
    } else facts.set("pullup_ohm", { key: "pullup_ohm", cmp: "not stated", value: null });
  }
  return { facts, where };
}

// Verda Inference launch prices, USD per million tokens (input, output); docs/verda.md. Unknown models: the dearest.
const PRICES: [RegExp, number, number][] = [[/^kimi-/, 1.9, 9.5], [/^glm-/, 0.98, 3.08]];
export function estimateUsd(model: string, usage: Pick<Usage, "prompt_tokens" | "completion_tokens">): number {
  const [, input, output] = PRICES.find(([pattern]) => pattern.test(model)) ?? [null, 1.9, 9.5];
  return (usage.prompt_tokens * input + usage.completion_tokens * output) / 1e6;
}

const ledgerPath = (env: Env) => env.FIGURE_LEDGER?.trim() || join(readerRoot(env), "figure-ledger.jsonl");
const budgetUsd = (env: Env) => (Number(env.FIGURE_BUDGET_USD) > 0 ? Number(env.FIGURE_BUDGET_USD) : 8);
function spentUsd(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split("\n").filter(Boolean).reduce((sum, line) => {
    try {
      return sum + (Number((JSON.parse(line) as { usd?: number }).usd) || 0);
    } catch {
      return sum;
    }
  }, 0);
}

export interface FigureDeps {
  env?: Env;
  config?: ReaderConfig;
  backends?: VisionBackend[];
  /** Already chosen and rendered application pages (tests); otherwise the PDF is downloaded and rendered. */
  pages?: ChosenPage[];
  log?: (line: string) => void;
}

/**
 * Fills ONLY what the text readings left empty. Returns the facts (changed or not) and a record of what was read.
 * Any failure leaves the facts as they were: the kit then fails its circuit check exactly as before.
 */
export async function figureFallback(facts: CircuitFacts, deps: FigureDeps = {}): Promise<{ facts: CircuitFacts; record: FigureRecord | null }> {
  const env = deps.env ?? process.env;
  const log = deps.log ?? (() => {});
  const missing = missingKinds(facts);
  if (!missing.decoupling.length && !missing.pullup) return { facts, record: null };
  const started = Date.now();
  const asked: FigureRecord["asked"] = [...(missing.decoupling.length ? ["decoupling" as const] : []), ...(missing.pullup ? ["pullup" as const] : [])];
  const config = deps.config ?? readerConfig(env);
  const record: FigureRecord = {
    asked, pages: [], provider: config.label, models: config.models, readings: 0, failed_readings: 0, facts: [], unsettled: [],
    tokens: { prompt: 0, completion: 0 }, estimated_usd: 0, seconds: 0,
  };
  const end = (skipped?: string) => {
    record.seconds = Math.round((Date.now() - started) / 100) / 10;
    if (skipped) record.skipped = skipped;
    log(`figure reading: ${skipped ?? `${record.facts.length} value(s) agreed from page(s) ${record.pages.join(", ")}, ${record.unsettled.length} left empty; about $${record.estimated_usd.toFixed(3)}`}`);
    return record;
  };
  const ledger = ledgerPath(env);
  if (!deps.backends && spentUsd(ledger) >= budgetUsd(env)) return { facts, record: end("the figure-reading budget is used up; nothing read") };

  let pages: ChosenPage[];
  try {
    if (deps.pages) pages = deps.pages;
    else {
      const pdf = await downloadPdf(facts.source_url, readerRoot(env));
      const numbers = applicationPages(await pageTexts(pdf));
      pages = await renderPages(pdf, numbers.map((n) => ({ n, kinds: ["application"], score: 0 })));
    }
  } catch (error) {
    return { facts, record: end(`the datasheet pages could not be rendered (${String(error instanceof Error ? error.message : error).slice(0, 120)})`) };
  }
  if (!pages.length) return { facts, record: end("no application-circuit page was found in the datasheet") };
  record.pages = pages.map((page) => page.n).sort((a, b) => a - b);

  const backends = deps.backends ?? backendsFor(config);
  const fieldQuestion = missing.decoupling.length && missing.pullup ? null : missing.pullup
    ? "Read only the printed value of the SDA/SCL pull-up resistors. A resistor with only a name and no value is not stated."
    : `Read only the printed decoupling capacitor values for ${missing.decoupling.join(", ")}. A capacitor drawn from a shared supply rail to ground counts for every pin tied to it.`;
  const limit = limiter(config.concurrency);
  const readings: Reading[] = [];
  await Promise.all(
    backends.flatMap((backend) =>
      Array.from({ length: config.readingsPerModel }, (_, reading) =>
        limit(async () => {
          record.readings++;
          const shown = reading % 2 ? [...pages].reverse() : pages;
          try {
            const question = fieldQuestion ?? WORDINGS[reading % WORDINGS.length] + LABELS;
            const answer = await backend.read(shown.map((p) => ({ n: p.n, png: p.png })), question, figureSchema(missing.decoupling, missing.pullup, reading), { reading });
            record.tokens.prompt += answer.usage.prompt_tokens;
            record.tokens.completion += answer.usage.completion_tokens;
            const usd = estimateUsd(backend.model, answer.usage);
            record.estimated_usd += usd;
            if (!deps.backends) {
              mkdirSync(dirname(ledger), { recursive: true });
              appendFileSync(ledger, `${JSON.stringify({ at: new Date().toISOString(), mpn: facts.mpn, model: backend.model, prompt_tokens: answer.usage.prompt_tokens, completion_tokens: answer.usage.completion_tokens, usd: Number(usd.toFixed(5)) })}\n`);
            }
            const read = figureFacts(answer.facts, shown.map((p) => p.n));
            readings.push({ id: `${backend.model}#${reading + 1}`, source: "vision", passes: new Map([["figure", read.facts]]), where: new Map([["figure", read.where]]) });
          } catch (error) {
            record.failed_readings++;
            log(`  figure reading ${backend.model}#${reading + 1}: ${String(error instanceof Error ? error.message : error).slice(0, 160)}`);
          }
        }),
      ),
    ),
  );
  record.estimated_usd = Number(record.estimated_usd.toFixed(4));
  if (!readings.length) return { facts, record: end("every figure reading failed") };

  const source = (page: number) => `figure on page ${page} (image reading)`;
  const wantedPins = new Map(missing.decoupling.map((name) => [normPin(name), name]));
  const decoupling = [...facts.decoupling];
  let pullup_ohm = facts.pullup_ohm;
  let pullup_source: string | undefined;
  const settled = new Set<string>();
  for (const v of vote(readings, ["figure"])) {
    const isCap = v.key.startsWith("decap:");
    // Only what was asked for: a pin the text readings already settled, or a pin not in the pin table, is ignored.
    const pin = isCap ? (wantedPins.get(v.key.slice(6)) ?? [...wantedPins.values()].find((name) => name.split(/[/,() ]+/).some((piece) => normPin(piece) === v.key.slice(6)))) : null;
    if (isCap ? !pin : !(v.key === "pullup_ohm" && missing.pullup)) continue;
    const name = isCap ? `decoupling ${pin}` : "pull-up value";
    if (!v.winner || v.winner.value === null || v.page === null) {
      record.unsettled.push({ fact: name, ...(pin ? { pin } : {}), seen: v.candidates.flatMap((c) => c.supporters.map(() => c.cmp)) });
      continue;
    }
    const votes = { for: v.winner.supporters.length, of: v.reporters };
    if (isCap && pin && !settled.has(pin)) {
      const farad = (v.winner.value as { farad: number }).farad;
      settled.add(pin);
      decoupling.push({ pin, farad, source: source(v.page) });
      record.facts.push({ kind: "decoupling", pin, value: farad, page: v.page, source: source(v.page), votes });
    } else if (!isCap) {
      pullup_ohm = v.winner.value as number;
      pullup_source = source(v.page);
      record.facts.push({ kind: "pullup", pin: null, value: pullup_ohm, page: v.page, source: pullup_source, votes });
    }
  }
  for (const name of missing.decoupling) {
    if (!settled.has(name) && !record.unsettled.some((u) => u.fact === `decoupling ${name}`)) record.unsettled.push({ fact: `decoupling ${name}`, pin: name, seen: [] });
  }
  end();
  return { facts: { ...facts, decoupling, pullup_ohm, ...(pullup_source ? { pullup_source } : {}), figure: record }, record };
}

/** Why a supply pin still has no decoupling value after the figure was read; null when the figure was not asked about it. */
export function figureNote(record: FigureRecord | undefined, pin: string): string | null {
  if (!record || !record.asked.includes("decoupling")) return null;
  const lead = "no decoupling value for this pin was agreed from the datasheet text";
  if (record.skipped) return `${lead}, and the figure was not read: ${record.skipped}; not guessed`;
  const open = record.unsettled.find((u) => u.pin && normPin(u.pin) === normPin(pin));
  if (!open) return null;
  const read = record.readings - record.failed_readings;
  const none = open.seen.filter((cmp) => cmp === "not stated").length;
  const pages = `page${record.pages.length > 1 ? "s" : ""} ${record.pages.join(", ")}`;
  if (open.seen.length && none === open.seen.length) return `${lead}, and the application circuit on ${pages} prints none for it (${none} of ${read} image readings); not guessed`;
  return `${lead}, and ${read} image readings of ${pages} did not agree on one (${open.seen.join(", ") || "none reported"}); not guessed`;
}
