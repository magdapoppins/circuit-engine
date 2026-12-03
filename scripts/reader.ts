// pnpm reader <MPN> [--url <datasheet PDF>] [--text-runs <raw-runs.json of a text run>] [--mode vision|both]
//                   [--no-judge] [--json] [--compare]
// Runs the reading wall for one part and prints the table. Without --url the whole existing pipeline runs with
// READER set (it finds the datasheet through Keenable); with --url only the wall runs, no Keenable call.
import { readFileSync } from "node:fs";
import { extractSpec, PASSES } from "../src/lib/driver/extract";
import { agree, type Facts } from "../src/lib/driver/spec";
import { readerConfig } from "../src/lib/reader/backend";
import { readingWall, readStoredReading } from "../src/lib/reader/index";
import type { ReadingBlock } from "../src/lib/reader/types";
import { show, voteCmp } from "../src/lib/reader/vote";

const args = process.argv.slice(2);
const flag = (name: string) => {
  const index = args.indexOf(name);
  return index >= 0 ? args.splice(index, 2)[1] : undefined;
};
const has = (name: string) => {
  const index = args.indexOf(name);
  if (index >= 0) args.splice(index, 1);
  return index >= 0;
};

/** Text readings of an earlier run (out/<mpn>/raw-runs.json), flattened with the pipeline's own functions. */
export function textRunsFrom(path: string): Record<string, Facts[]> {
  const raw = JSON.parse(readFileSync(path, "utf8")) as { pass: string; run: number; structured: Record<string, unknown> }[];
  const runs: Record<string, Facts[]> = {};
  for (const entry of [...raw].sort((a, b) => a.run - b.run)) {
    const pass = PASSES.find((p) => p.name === entry.pass);
    if (pass) (runs[entry.pass] ??= []).push(pass.facts(entry.structured));
  }
  return runs;
}

export function table(mpn: string, block: ReadingBlock): string {
  const lines: string[] = [];
  const s = block.stats;
  lines.push(`${mpn}: reading wall (${block.mode}), backend: ${block.backend}, provider: ${block.provider}`);
  lines.push(`models ${block.models.join(", ")} | ${block.readings} readings | pages ${block.pages.map((p) => `${p.n}:${p.kind}`).join(" ")} (${s.pages} of ${s.pages_in_document})`);
  lines.push(`requests ${s.requests} (${s.cached_requests} cached, ${s.failed_requests} failed) | tokens in ${s.prompt_tokens} out ${s.completion_tokens}${s.image_tokens === null ? "" : ` (images ${s.image_tokens})`} | ${s.tokens_per_second ?? "-"} tokens/s | ${s.page_images_per_second ?? "-"} page images/s | ${s.seconds} s${s.gpu ? ` | ${s.gpu}` : ""}`);
  lines.push(`settled: ${s.settled.vote} by vote, ${s.settled.run} by run (${s.judge_runs} judge runs), ${s.settled.unsettled} unsettled${block.blocking.length ? ` | BLOCKING: ${block.blocking.join(", ")}` : ""}`);
  lines.push("");
  const readings = [...new Set(block.grid.map((cell) => cell.reading))];
  const mark: Record<string, string> = { "not shown": ".", read: "o", agrees: "+", differs: "X", failed: "!" };
  lines.push(`grid (page x reading; + agrees, X differs, o read, . not shown, ! failed)`);
  for (const reading of readings) lines.push(`  ${reading.padEnd(28)} ${block.pages.map((p) => mark[block.grid.find((c) => c.reading === reading && c.page === p.n)?.state ?? "not shown"]).join(" ")}`);
  lines.push("");
  lines.push(`${"fact".padEnd(34)} ${"settled".padEnd(9)} ${"votes".padEnd(6)} ${"page".padEnd(4)} value`);
  for (const fact of block.facts) {
    lines.push(`${fact.name.slice(0, 34).padEnd(34)} ${fact.settled_by.padEnd(9)} ${`${fact.votes.for}/${fact.votes.of}`.padEnd(6)} ${String(fact.page ?? "-").padEnd(4)} ${(fact.value ?? "-").slice(0, 90)}`);
    if (fact.candidates && (fact.settled_by !== "vote" || fact.candidates.length > 1)) {
      for (const c of fact.candidates) lines.push(`${"".padEnd(34)}   candidate ${c.value.slice(0, 70)} <- ${c.supporters.join(", ")}${c.run ? ` | run: ${c.run.verdict} (${c.run.detail})` : ""}`);
    }
    if (fact.decided_by) lines.push(`${"".padEnd(34)}   decided by: ${fact.decided_by}`);
  }
  return lines.join("\n");
}

export interface Comparison {
  agree: number;
  /** Text had an agreed value; the wall ends on another value or on none. */
  changed: { name: string; text: string; vision: string | null; wall: string | null; settled_by: string; page: number | null }[];
  /** Text had no agreed value; the vision readings settle one. */
  added: { name: string; value: string; page: number | null }[];
  /** Text had an agreed value the vision readings did not report (page not chosen, or not on the pages). */
  text_only: number;
  by_run: { name: string; value: string | null; decided_by: string }[];
}

/**
 * Driver facts: what the text pipeline's own rule agreed on, against the vision readings alone and against the
 * wall with both. `visionOnly` and `both` are the blocks of the two wall runs over the same cached readings.
 */
export function compare(textRuns: Record<string, Facts[]>, visionOnly: ReadingBlock, both: ReadingBlock): Comparison {
  const text = new Map<string, string>();
  for (const runs of Object.values(textRuns)) {
    const agreedKeys = agree(runs).agreed;
    for (const key of agreedKeys.keys()) {
      const fact = runs.map((run) => run.get(key)).find((f) => f && runs.filter((r) => r.get(key)?.cmp === f.cmp).length >= 2);
      if (fact) text.set(key, show(key, voteCmp(fact)));
    }
  }
  const vision = new Map(visionOnly.facts.map((f) => [f.name, f]));
  const out: Comparison = { agree: 0, changed: [], added: [], text_only: 0, by_run: [] };
  for (const fact of both.facts) {
    if (fact.name.startsWith("circuit.") || fact.name === "datasheet_revision" || fact.name === "manufacturer") continue;
    const t = text.get(fact.name);
    const v = vision.get(fact.name);
    if (fact.settled_by === "run") out.by_run.push({ name: fact.name, value: fact.value, decided_by: fact.decided_by ?? "" });
    if (t === undefined) {
      if (v?.value && fact.value) out.added.push({ name: fact.name, value: fact.value, page: fact.page });
    } else if (!v) out.text_only++;
    else if (fact.value === t && (v.value === t || v.value === null)) out.agree++;
    else out.changed.push({ name: fact.name, text: t, vision: v.value ?? (v.candidates?.map((c) => `${c.value} (${c.supporters.length})`).join(" / ") ?? null), wall: fact.value, settled_by: fact.settled_by, page: fact.page });
  }
  return out;
}

async function main() {
  const url = flag("--url");
  const textRuns = flag("--text-runs");
  const mode = (flag("--mode") ?? (textRuns ? "both" : "vision")) as "vision" | "both";
  const judge = !has("--no-judge");
  const json = has("--json");
  const questions = flag("--questions")?.split(",");
  const mpn = args[0];
  if (!mpn) {
    console.error("usage: pnpm reader <MPN> [--url <datasheet PDF>] [--text-runs <raw-runs.json>] [--mode vision|both] [--no-judge] [--json]");
    process.exit(2);
  }
  const log = (line: string) => console.error(line);
  let block: ReadingBlock | null;
  if (url && textRuns && has("--compare")) {
    // Same cached readings three ways: text rule alone, vision readings alone, both with the run as judge.
    const runs = textRunsFrom(textRuns);
    const visionOnly = (await readingWall({ mpn, url, mode: "vision", judge: false, log, config: readerConfig(), questions })).block;
    block = (await readingWall({ mpn, url, mode: "both", textRuns: runs, judge, log, config: readerConfig(), questions })).block;
    console.log(JSON.stringify({ mpn, comparison: compare(runs, visionOnly, block), stats: block.stats, blocking: block.blocking, circuit: block.facts.filter((f) => /^circuit\.(decap|pullup|addr|supply|pin_count|address_pins)/.test(f.name)) }, null, 1));
    return;
  }
  if (url) {
    block = (await readingWall({ mpn, url, mode, textRuns: textRuns ? textRunsFrom(textRuns) : undefined, judge, log, config: readerConfig(), questions })).block;
  } else {
    process.env.READER = mode;
    const extraction = await extractSpec(mpn, { log });
    if (!extraction.spec) console.error(`no spec: ${extraction.error ?? "unknown"}`);
    block = readStoredReading(mpn);
  }
  if (!block) {
    console.error("the reading wall did not run (see the log above)");
    process.exit(1);
  }
  console.log(json ? JSON.stringify(block, null, 1) : table(mpn, block));
}

if (process.argv[1]?.endsWith("reader.ts")) void main();
