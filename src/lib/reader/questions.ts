// What one reading is asked. The fact schemas are the text pipeline's own passes (src/lib/driver/extract.ts and
// src/lib/kit/facts.ts), unchanged, plus for every fact the page it is printed on and a short pointer to the place.
// Passes are grouped into four questions so each request carries only the pages that question needs.
import { PASSES as DRIVER_PASSES } from "../driver/extract";
import type { Facts } from "../driver/spec";
import { PASSES as CIRCUIT_PASSES } from "../kit/facts";
import type { ChosenPage, PageKind } from "./types";

export interface ReaderPass {
  /** Pass name; circuit passes are prefixed "circuit.". */
  id: string;
  schema: Record<string, unknown>;
  facts: (raw: Record<string, unknown>) => Facts;
}

export const READER_PASSES: ReaderPass[] = [
  ...DRIVER_PASSES.map((p) => ({ id: p.name, schema: p.schema, facts: p.facts })),
  ...CIRCUIT_PASSES.map((p) => ({ id: `circuit.${p.name}`, schema: p.schema, facts: p.facts })),
];

export interface Question {
  id: string;
  passes: string[];
  /** Page kinds this question needs, most useful first. */
  kinds: PageKind[];
  maxPages: number;
  /** Three wordings of the same question; a reading uses one of them. */
  wordings: string[];
}

export const QUESTIONS: Question[] = [
  {
    id: "bus",
    passes: ["identity", "operation", "circuit.bus"],
    kinds: ["address", "timing", "front", "application"],
    maxPages: 6,
    wordings: [
      "From these datasheet pages, report how the part is addressed and operated on its digital bus: the 7-bit I2C addresses and what selects each one, the supply range, pull-ups, start-up and conversion times, any write needed before the first measurement, and the checksum.",
      "Read the address table, the operating conditions and the timing figures on these pages. Report the bus identity of the part, every selectable 7-bit address with the pin levels that select it, and the timings and checksum parameters a driver needs.",
      "You are checking a driver's bus settings against the paper. Go through these pages and report the part's addresses (with the strap levels per address, from the printed table), supply limits, required pull-ups, power-up and conversion times, required start writes and CRC parameters.",
    ],
  },
  {
    id: "map",
    passes: ["map"],
    kinds: ["register_map"],
    maxPages: 6,
    wordings: [
      "From these datasheet pages, report the register map (or, for a command device, the command list) as printed: addresses, widths, access, reset values and bit fields.",
      "Read every register table or command table on these pages and report each register or command with its address or code, width, reset value and bit fields. Report only rows printed on these pages.",
      "List the registers and commands these pages define. Take addresses, reset values and bit positions from the tables as drawn, cell by cell.",
    ],
  },
  {
    id: "convert",
    passes: ["measurements", "examples"],
    kinds: ["formula", "examples", "register_map"],
    maxPages: 6,
    wordings: [
      "From these datasheet pages, report how each measured quantity is read and converted to a physical value (where the raw word is, byte order, bit field, sign, scale and offset or formula), and every worked example the pages print that pairs a raw output value with a physical value.",
      "Read the conversion formulas, data format tables and example calculations on these pages. Report each measurement's raw data location and exact conversion, and each printed raw-value/physical-value pair. Do not compute examples yourself.",
      "A driver's decode will be tested against the examples printed here. Report the decode of every measurement (register or command, bytes, bits, signedness, LSB size, offset) and copy every printed example row: raw word and the value the datasheet prints for it.",
    ],
  },
  {
    id: "circuit",
    passes: ["circuit.pins", "circuit.decoupling"],
    kinds: ["pinout", "application"],
    maxPages: 5,
    wordings: [
      "From these datasheet pages, report the pin table of the main package and the decoupling capacitor each supply pin needs. Capacitor values are often printed only inside the application circuit drawing: read the labels in the figures.",
      "Read the pin configuration drawing, the pin function table and the typical application circuit on these pages. Report every pin with its number, name and role, and the bypass capacitor value drawn or stated for each supply pin.",
      "You are drawing the minimal circuit for this part. From the pin table and the application schematic on these pages, report each pin (number, name, role, where it goes) and the decoupling capacitor value at each supply pin, as labelled in the schematic or text.",
    ],
  },
];

const PAGE = { type: "integer", description: "datasheet page number (as given with the images) this is printed on; 0 if you cannot point to one" };
const WHERE = { type: "string", description: "short pointer to the place on that page, such as 'Table 7-3, row 2' or 'Figure 8-1, capacitor label'; a pointer, never a quotation" };

type Schema = { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; description?: string };

/** The pass schema with a page and a pointer on every list entry, and `_pages` for the single-valued fields. */
export function withPages(schema: Record<string, unknown>): Record<string, unknown> {
  const source = schema as Schema;
  const properties: Record<string, Schema> = {};
  const single: string[] = [];
  for (const [name, property] of Object.entries(source.properties ?? {})) {
    if (property.type === "array" && property.items?.type === "object") {
      const items = property.items;
      properties[name] = {
        ...property,
        items: { ...items, properties: { ...items.properties, page: PAGE, where: WHERE }, required: [...(items.required ?? []), "page", "where"] },
      };
    } else {
      properties[name] = property;
      single.push(name);
    }
  }
  if (single.length) {
    properties._pages = {
      type: "object",
      description: "for each of these fields, the datasheet page number its value was read from (0 if not found on the pages)",
      properties: Object.fromEntries(single.map((name) => [name, { type: "integer" }])),
      required: single,
    };
  }
  return { type: "object", properties, required: Object.keys(properties) };
}

/** Deterministic reordering, so no two readings are the same request. */
function rotate<T>(items: T[], by: number): T[] {
  if (!items.length) return items;
  const k = ((by % items.length) + items.length) % items.length;
  const turned = [...items.slice(k), ...items.slice(0, k)];
  return by % 2 === 1 ? turned.reverse() : turned;
}

export function questionSchema(question: Question, reading: number): Record<string, unknown> {
  const passes = rotate(question.passes, reading).map((id) => {
    const pass = READER_PASSES.find((p) => p.id === id)!;
    const augmented = withPages(pass.schema) as Schema;
    return [id.replace(".", "_"), { ...augmented, properties: Object.fromEntries(rotate(Object.entries(augmented.properties ?? {}), reading)) }] as const;
  });
  return { type: "object", properties: Object.fromEntries(passes), required: passes.map(([id]) => id) };
}

/**
 * The pages one question looks at: the best page of each kind it needs first (a conversion question must also see
 * the register table that says where the data register is), then the next best of each, up to the question's
 * limit; in a different order per reading.
 */
export function pagesFor(question: Question, pages: ChosenPage[], reading = 0): ChosenPage[] {
  const kindsOf = (page: ChosenPage): PageKind[] => (page.n === 1 && !page.kinds.includes("front") ? [...page.kinds, "front"] : page.kinds);
  const perKind = question.kinds.map((kind) =>
    pages.filter((page) => kindsOf(page).includes(kind)).sort((a, b) => (b.kind_scores?.[kind] ?? 0) - (a.kind_scores?.[kind] ?? 0) || kindsOf(a).indexOf(kind) - kindsOf(b).indexOf(kind) || b.score - a.score),
  );
  const picked: ChosenPage[] = [];
  for (let round = 0; picked.length < question.maxPages && perKind.some((list) => list.length > round); round++) {
    for (const list of perKind) {
      const page = list[round];
      if (page && !picked.includes(page) && picked.length < question.maxPages) picked.push(page);
    }
  }
  if (!picked.length) picked.push(...pages.slice(0, question.maxPages));
  picked.sort((a, b) => a.n - b.n);
  return rotate(picked, reading);
}

export interface PassReading {
  facts: Facts;
  /** Fact key -> where this reading says it is printed. */
  where: Map<string, { page: number; pointer: string }>;
}

/** One question's raw answer -> per pass: the facts (the text pipeline's own flattening) and where each was read. */
export function readAnswer(question: Question, raw: Record<string, unknown>, shownPages: number[]): Map<string, PassReading> {
  const out = new Map<string, PassReading>();
  for (const id of question.passes) {
    const pass = READER_PASSES.find((p) => p.id === id)!;
    const answer = raw[id.replace(".", "_")] ?? raw[id];
    if (!answer || typeof answer !== "object" || Array.isArray(answer)) continue;
    const body = { ...(answer as Record<string, unknown>) };
    // A single-valued field the reading itself says it found on no page is not a reading of the pages.
    const pointed = (body._pages && typeof body._pages === "object" ? body._pages : {}) as Record<string, unknown>;
    for (const [name, page] of Object.entries(pointed)) if (page === 0) delete body[name];
    // A command table without a duration column gives 0 for every command: "not printed here", not "immediate".
    if (Array.isArray(body.commands)) {
      body.commands = body.commands.map((command: unknown) =>
        command && typeof command === "object" && (command as { max_duration_ms?: unknown }).max_duration_ms === 0 ? { ...command, max_duration_ms: null } : command,
      );
    }
    let facts: Facts;
    try {
      facts = pass.facts(body);
    } catch {
      continue;
    }
    const where: PassReading["where"] = new Map();
    const note = (part: Record<string, unknown>, page: unknown, pointer: unknown) => {
      if (typeof page !== "number" || !shownPages.includes(page)) return;
      let partial: Facts;
      try {
        partial = pass.facts(part);
      } catch {
        return;
      }
      for (const [key, fact] of partial) {
        if (!where.has(key) && facts.get(key)?.cmp === fact.cmp) where.set(key, { page, pointer: typeof pointer === "string" ? pointer.slice(0, 80) : "" });
      }
    };
    const pages = (body._pages && typeof body._pages === "object" ? body._pages : {}) as Record<string, unknown>;
    for (const [name, value] of Object.entries(body)) {
      if (name === "_pages") continue;
      if (Array.isArray(value) && value.some((item) => item && typeof item === "object")) {
        for (const item of value) if (item && typeof item === "object") note({ [name]: [item] }, (item as { page?: unknown }).page, (item as { where?: unknown }).where);
      } else note({ [name]: value }, pages[name], "");
    }
    out.set(id, { facts, where });
  }
  return out;
}
