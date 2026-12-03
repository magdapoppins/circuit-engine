// pnpm exec tsx --env-file-if-exists=.env.local scripts/catalogue.ts <file with part numbers> [--concurrency N]
//                [--progress <file.json>] [--mode vision|both] [--prove]
// Runs the reading wall for many parts and keeps a progress file a live counter can poll:
// {parts, done, proven, not_proven, readings, readings_per_second, ...}.
// A line of the input file is "MPN" or "MPN <datasheet PDF URL>" (# starts a comment). With a URL only the wall
// runs for that part (no Keenable call); without one the existing pipeline finds the datasheet with READER set.
// --prove also generates the driver and runs the gate (the existing runDriver), which is what "proven" counts;
// without it a part counts as "read" and proven stays 0.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { extractSpec } from "../src/lib/driver/extract";
import { runDriver } from "../src/lib/driver/run";
import { limiter, readerConfig } from "../src/lib/reader/backend";
import { readingWall, readStoredReading } from "../src/lib/reader/index";
import { readerRoot } from "../src/lib/reader/pages";
import type { ReadingBlock } from "../src/lib/reader/types";

export interface CatalogueProgress {
  started_at: string;
  updated_at: string;
  finished: boolean;
  backend: string;
  provider: string;
  models: string[];
  gpu?: string;
  parts: number;
  done: number;
  running: string[];
  proven: number;
  not_proven: number;
  /** Parts whose wall ran but that were not put through the gate (no --prove). */
  read_only: number;
  failed: number;
  readings: number;
  readings_per_second: number;
  page_images: number;
  tokens: number;
  tokens_per_second: number;
  seconds: number;
  facts: { vote: number; run: number; unsettled: number };
  results: { mpn: string; state: "proven" | "not proven" | "read" | "failed"; readings: number; settled?: ReadingBlock["stats"]["settled"]; blocking?: string[]; reason?: string; seconds: number }[];
}

export function parseParts(text: string): { mpn: string; url?: string }[] {
  return text
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean)
    .map((line) => {
      const [mpn, url] = line.split(/[\s,;]+/);
      return { mpn, ...(url && /^https?:\/\//.test(url) ? { url } : {}) };
    });
}

/** Adds one finished part to the counters. Pure, so the live counter's arithmetic is tested. */
export function addResult(progress: CatalogueProgress, result: CatalogueProgress["results"][number], block: ReadingBlock | null, now = Date.now()): CatalogueProgress {
  const next = { ...progress, results: [...progress.results, result], facts: { ...progress.facts } };
  next.done++;
  next.running = next.running.filter((mpn) => mpn !== result.mpn);
  if (result.state === "proven") next.proven++;
  else if (result.state === "not proven") next.not_proven++;
  else if (result.state === "read") next.read_only++;
  else next.failed++;
  if (block) {
    next.readings += block.readings;
    next.page_images += block.grid.filter((cell) => cell.state !== "not shown" && cell.state !== "failed").length;
    next.tokens += block.stats.prompt_tokens + block.stats.completion_tokens;
    for (const key of ["vote", "run", "unsettled"] as const) next.facts[key] += block.stats.settled[key];
  }
  next.seconds = Math.round((now - Date.parse(next.started_at)) / 100) / 10;
  next.readings_per_second = Number((next.readings / Math.max(next.seconds, 0.1)).toFixed(3));
  next.tokens_per_second = Math.round(next.tokens / Math.max(next.seconds, 0.1));
  next.updated_at = new Date(now).toISOString();
  return next;
}

async function main() {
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
  const concurrency = Math.max(1, Number(flag("--concurrency")) || 4);
  const mode = (flag("--mode") ?? "vision") as "vision" | "both";
  const prove = has("--prove");
  const progressPath = resolve(flag("--progress") ?? `${readerRoot()}/catalogue-progress.json`);
  if (!args[0]) {
    console.error("usage: scripts/catalogue.ts <file with part numbers> [--concurrency N] [--progress file.json] [--mode vision|both] [--prove]");
    process.exit(2);
  }
  const parts = parseParts(readFileSync(args[0], "utf8"));
  const config = readerConfig();
  process.env.READER = mode;
  let progress: CatalogueProgress = {
    started_at: new Date().toISOString(), updated_at: new Date().toISOString(), finished: false,
    backend: config.label, provider: config.provider, models: config.models, ...(config.gpu ? { gpu: config.gpu } : {}),
    parts: parts.length, done: 0, running: [], proven: 0, not_proven: 0, read_only: 0, failed: 0,
    readings: 0, readings_per_second: 0, page_images: 0, tokens: 0, tokens_per_second: 0, seconds: 0,
    facts: { vote: 0, run: 0, unsettled: 0 }, results: [],
  };
  const save = () => {
    mkdirSync(dirname(progressPath), { recursive: true });
    writeFileSync(`${progressPath}.part`, JSON.stringify(progress, null, 1));
    renameSync(`${progressPath}.part`, progressPath); // a reader never sees half a file
  };
  save();
  const limit = limiter(concurrency);
  await Promise.all(
    parts.map(({ mpn, url }) =>
      limit(async () => {
        const started = Date.now();
        progress = { ...progress, running: [...progress.running, mpn] };
        save();
        let state: CatalogueProgress["results"][number]["state"] = "failed";
        let reason: string | undefined;
        let block: ReadingBlock | null = null;
        try {
          if (prove) {
            const run = await runDriver(mpn, { datasheetUrl: url });
            state = run.proven ? "proven" : "not proven";
            reason = run.evidence.reason;
            block = readStoredReading(mpn);
          } else if (url) {
            block = (await readingWall({ mpn, url, mode, config })).block;
            state = "read";
          } else {
            const extraction = await extractSpec(mpn);
            block = readStoredReading(mpn);
            state = block && extraction.spec ? "read" : "failed";
            reason = extraction.error;
          }
        } catch (error) {
          reason = String(error instanceof Error ? error.message : error).slice(0, 200);
        }
        progress = addResult(progress, { mpn, state, readings: block?.readings ?? 0, settled: block?.stats.settled, blocking: block?.blocking, reason, seconds: Math.round((Date.now() - started) / 100) / 10 }, block);
        save();
        console.error(`${progress.done}/${progress.parts} ${mpn}: ${state}${reason ? ` (${reason})` : ""} | ${progress.readings} readings, ${progress.readings_per_second}/s`);
      }),
    ),
  );
  progress = { ...progress, finished: true, updated_at: new Date().toISOString() };
  save();
  console.log(JSON.stringify({ ...progress, results: undefined }, null, 1));
  console.error(`progress file: ${progressPath}`);
}

if (process.argv[1]?.endsWith("catalogue.ts")) void main();
