import type { ReadingBlock, ReadingFact } from "@/lib/reader/types";

export const REPLAY_SECONDS = 20;
const LAST_RESPONSE = 18;

export type FactStatus = "agreed" | "disputed" | "blocking";
export type WallFact = Pick<ReadingFact, "name" | "page" | "value" | "settled_by" | "votes" | "decided_by"> & {
  status: FactStatus;
  appearsAt: number;
  candidates?: { value: string; votes: number }[];
};

export interface WallRun {
  part: string;
  source: string;
  finishedAt: string;
  pageCount: number;
  pages: (ReadingBlock["pages"][number] & { appearsAt: number | null })[];
  readings: number[];
  requests: number;
  failed: number;
  facts: WallFact[];
}

export interface Recording {
  block: Pick<ReadingBlock, "source_url" | "pages" | "blocking" | "facts" | "stats">;
  audit: {
    finished_at: string;
    requests: {
      question: string;
      reading: string;
      pages: number[];
      ok: boolean;
      cached: boolean;
      usage: { seconds: number } | null;
    }[];
    pointers: { reading: string; pass: string; key: string; page: number }[];
  };
}

// Keep the full audit (including model pointers and error strings) server-side.
// This is the question-to-pass split used by the recorded reader on 3 Dec.
const PASSES: Record<string, string[]> = {
  bus: ["identity", "operation", "circuit.bus"],
  map: ["map"],
  convert: ["measurements", "examples"],
  circuit: ["circuit.pins", "circuit.decoupling"],
};

export function toWallRun(part: string, { block, audit }: Recording): WallRun {
  const longest = Math.max(1, ...audit.requests.flatMap((r) => r.ok && !r.cached && r.usage ? [r.usage.seconds] : []));
  const readingEnds = new Map<string, number>();
  const pageStarts = new Map<number, number>();
  const passTimes = new Map<string, number>();

  // Only successful request durations are recorded, not absolute per-request times.
  // Use those durations for relative pacing, show cached responses first, and do
  // not assign a made-up failure time. The actual vote is after the responses.
  for (const request of audit.requests) {
    const time = request.cached && request.ok ? 0
      : request.ok && request.usage ? request.usage.seconds / longest * LAST_RESPONSE
      : REPLAY_SECONDS;
    readingEnds.set(request.reading, Math.max(time, readingEnds.get(request.reading) ?? 0));
    if (!request.ok) continue;
    for (const page of request.pages) pageStarts.set(page, Math.min(time, pageStarts.get(page) ?? Infinity));
    for (const pass of PASSES[request.question] ?? []) passTimes.set(`${request.reading}|${pass}`, time);
  }

  const factStarts = new Map<string, number>();
  for (const { reading, pass, key, page } of audit.pointers) {
    const time = passTimes.get(`${reading}|${pass}`);
    if (time === undefined) continue;
    const factName = pass.startsWith("circuit.") ? `circuit.${key}` : key;
    const id = `${page}|${factName}`;
    factStarts.set(id, Math.min(time, factStarts.get(id) ?? Infinity));
  }

  const blockers = new Set(block.blocking);
  return {
    part,
    source: block.source_url,
    finishedAt: audit.finished_at,
    pageCount: block.stats.pages_in_document,
    pages: block.pages.map((page) => ({ ...page, appearsAt: pageStarts.get(page.n) ?? null })),
    readings: [...readingEnds.values()],
    failed: block.stats.failed_requests,
    requests: block.stats.requests,
    facts: block.facts.map(({ name, page, settled_by, value, votes, candidates, decided_by }) => ({
      name, page, value, votes, settled_by, decided_by,
      status: blockers.has(name) ? "blocking" : settled_by === "unsettled" ? "disputed" : "agreed",
      appearsAt: page === null ? REPLAY_SECONDS : factStarts.get(`${page}|${name}`) ?? REPLAY_SECONDS,
      candidates: candidates?.map((candidate) => ({ value: candidate.value, votes: candidate.supporters.length })),
    })),
  };
}

const LABELS: Record<string, string> = {
  conversion_time_ms: "Conversion time",
  addr_default: "Default I²C address",
  "circuit.decap:VS": "VS bypass capacitor",
  "circuit.pullup_ohm": "I²C pull-up",
};

export function factLabel(name: string, part: string): string {
  if (name === "meas:reg0x00@0" && part === "OPT4001") return "Lux decode";
  const command = /^cmd:([\dA-F]+):duration$/i.exec(name);
  if (command) return `0x${command[1]} command duration`;
  return LABELS[name] ?? name.replace(/^circuit\./, "").replaceAll("_", " ");
}

export function factValue(name: string, value: string): string {
  if ((name.includes("_ms") || name.endsWith(":duration")) && /^\d+(\.\d+)?$/.test(value)) return `${value} ms`;
  if (name === "circuit.decap:VS" && value === "1e-7") return "0.1 µF";
  if (name === "circuit.pullup_ohm" && value === "3300") return "3.3 kΩ";
  return value;
}
