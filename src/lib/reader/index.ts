// The reading wall: vision models read the datasheet's pages as images, K readings per model, the readings vote
// per fact, and a disputed decode is settled by running each candidate through the existing gate.
// Called from the text pipeline behind READER=text|vision|both (default text: this module is not even loaded).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultLlm, type Generate } from "../driver/generate";
import type { Agreement, Facts } from "../driver/spec";
import { stageSignal } from "../run-stage";
import { backendsFor, limiter, readerConfig, type ReaderConfig } from "./backend";
import { judgeMeasurement, type JudgeDeps, type JudgeOutcome } from "./judge";
import { datasheetPages, readerRoot, type Pdf } from "./pages";
import { pagesFor, QUESTIONS, questionSchema, readAnswer, READER_PASSES, type Question } from "./questions";
import type { CellState, ChosenPage, ReadingBlock, ReadingFact, Usage, VisionBackend } from "./types";
import { feedsCode, runCanJudge, show, vote, type FactVote, type Reading } from "./vote";

export type ReaderMode = "text" | "vision" | "both";

export function readerMode(env: Record<string, string | undefined> = process.env): ReaderMode {
  const value = env.READER?.trim().toLowerCase();
  return value === "vision" || value === "both" ? value : "text";
}

export const DRIVER_PASS_IDS = ["identity", "map", "operation", "measurements", "examples"];

export interface WallInput {
  mpn: string;
  /** The datasheet the text pipeline chose. */
  url: string;
  mode?: "vision" | "both";
  /** READER=both: the text pipeline's readings, per pass name. */
  textRuns?: Record<string, Facts[]>;
  log?: (line: string) => void;
  config?: ReaderConfig;
  backends?: VisionBackend[];
  /** Already chosen and rendered pages (tests); otherwise the PDF is downloaded and rendered. */
  pages?: { pdf: Pick<Pdf, "sha256" | "pages">; pages: ChosenPage[] };
  /** Driver generator for the judge runs; the pipeline's own by default. */
  generate?: Generate;
  /** The gate's host test for the judge runs; the existing gate by default (tests inject a fake). */
  judgeHost?: JudgeDeps["host"];
  /** false: disputed decodes are not run (they stay unsettled). */
  judge?: boolean;
  maxJudged?: number;
  root?: string;
  /** Ask only these questions (ids from questions.ts); all by default. */
  questions?: string[];
}

export interface WallResult {
  /** Agreement over the driver passes, in the shape buildSpec takes. */
  agreement: Agreement;
  block: ReadingBlock;
  votes: FactVote[];
  judged: Map<string, JudgeOutcome>;
}

interface Request {
  question: Question;
  backend: VisionBackend;
  reading: number;
  readingId: string;
  pages: ChosenPage[];
  ok: boolean;
  cached: boolean;
  usage: Usage | null;
  error?: string;
}

const safe = (text: string) => text.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
export const storedReadingPath = (mpn: string, root = readerRoot()) => join(root, "parts", `${safe(mpn.toUpperCase())}.json`);

/** The reading block of the last wall run for a part, for the kit result. Null when the wall did not run. */
export function readStoredReading(mpn: string, root = readerRoot()): ReadingBlock | null {
  try {
    return (JSON.parse(readFileSync(storedReadingPath(mpn, root), "utf8")) as { block: ReadingBlock }).block;
  } catch {
    return null;
  }
}

export async function readingWall(input: WallInput): Promise<WallResult> {
  const started = Date.now();
  const log = input.log ?? (() => {});
  const config = input.config ?? readerConfig();
  const backends = input.backends ?? backendsFor(config);
  const root = input.root ?? readerRoot();
  const mode = input.mode ?? "vision";
  const { pdf, pages } = input.pages ?? (await datasheetPages(input.url, { cap: Number(process.env.READER_PAGE_CAP) || undefined, root }));
  log(`reading wall: ${pages.length} of ${pdf.pages} pages (${pages.map((p) => p.n).join(", ")}), ${backends.length} model(s) x ${config.readingsPerModel} reading(s), backend ${config.label}`);

  // ---- the readings: question x model x reading, all in flight up to the concurrency limit ----
  const limit = limiter(config.concurrency);
  const questions = QUESTIONS.filter((q) => !input.questions || input.questions.includes(q.id));
  const readings = new Map<string, Reading>();
  const requests: Request[] = [];
  const readingStart = Date.now();
  await Promise.all(
    backends.flatMap((backend) =>
      Array.from({ length: config.readingsPerModel }, (_, reading) => {
        const readingId = `${backend.model}#${reading + 1}`;
        const entry: Reading = { id: readingId, source: "vision", passes: new Map(), where: new Map() };
        readings.set(readingId, entry);
        return questions.map((question) =>
          limit(async () => {
            stageSignal()?.throwIfAborted();
            const shown = pagesFor(question, pages, reading);
            const request: Request = { question, backend, reading, readingId, pages: shown, ok: false, cached: false, usage: null };
            requests.push(request);
            const cache = join(root, "cache", pdf.sha256.slice(0, 16), `${question.id}-${safe(backend.model)}-r${reading + 1}-p${shown.map((p) => p.n).sort((a, b) => a - b).join("_")}.json`);
            let answer: { facts: Record<string, unknown>; usage: Usage } | null = null;
            if (existsSync(cache)) {
              answer = JSON.parse(readFileSync(cache, "utf8")) as { facts: Record<string, unknown>; usage: Usage };
              request.cached = true;
            } else {
              try {
                answer = await backend.read(shown.map((p) => ({ n: p.n, png: p.png })), question.wordings[reading % question.wordings.length], questionSchema(question, reading), { reading });
                stageSignal()?.throwIfAborted();
                mkdirSync(dirname(cache), { recursive: true });
                writeFileSync(cache, JSON.stringify({ ...answer, backend: backend.label, model: backend.model, reading: reading + 1, pages: shown.map((p) => p.n) }, null, 1));
              } catch (error) {
                stageSignal()?.throwIfAborted();
                request.error = String(error instanceof Error ? error.message : error).slice(0, 200);
              }
            }
            log(`  ${question.id} ${readingId}: ${request.error ?? (request.cached ? "cached" : `ok (${answer?.usage.seconds.toFixed(0)} s)`)}`);
            if (!answer) return;
            request.ok = true;
            request.usage = answer.usage;
            for (const [pass, read] of readAnswer(question, answer.facts, shown.map((p) => p.n))) {
              entry.passes.set(pass, read.facts);
              entry.where!.set(pass, read.where);
            }
          }),
        );
      }).flat(),
    ),
  );
  const readingSeconds = (Date.now() - readingStart) / 1000;

  // ---- the vote ----
  const all: Reading[] = [...readings.values()];
  if (mode === "both") {
    const text = new Map<number, Reading>();
    for (const [pass, runs] of Object.entries(input.textRuns ?? {})) {
      runs.forEach((facts, index) => {
        if (!text.has(index)) text.set(index, { id: `text#${index + 1}`, source: "text", passes: new Map() });
        text.get(index)!.passes.set(pass, facts);
      });
    }
    all.push(...text.values());
  }
  const votes = vote(all, READER_PASSES.map((p) => p.id));

  // ---- the run as judge ----
  const agreed = new Map<string, unknown>();
  for (const v of votes) if (v.winner && DRIVER_PASS_IDS.includes(v.pass)) agreed.set(v.key, v.winner.value);
  const judged = new Map<string, JudgeOutcome>();
  const open = votes.filter((v) => !v.winner && runCanJudge(v.pass, v.key));
  if (input.judge !== false && open.length) {
    const generate = input.generate ?? defaultLlm();
    const meta = { mpn: input.mpn, datasheet_url: input.url, fetched_at: new Date().toISOString() };
    const workDir = join(root, "judge", safe(input.mpn), String(Date.now()));
    const outcomes = await Promise.all(
      open.slice(0, input.maxJudged ?? 4).map((v) => judgeMeasurement(meta, agreed, v.key, v.candidates, { generate, workDir, log, host: input.judgeHost })),
    );
    open.slice(0, outcomes.length).forEach((v, index) => judged.set(`${v.pass}|${v.key}`, outcomes[index]));
    for (const [id, outcome] of judged) if (outcome.winner) agreed.set(id.split("|").slice(1).join("|"), outcome.winner.value);
  }

  stageSignal()?.throwIfAborted();
  // ---- the result ----
  const facts: ReadingFact[] = [];
  const disputed: Agreement["disputed"] = [];
  const kept = new Map<string, string | null>();
  for (const v of votes) {
    const outcome = judged.get(`${v.pass}|${v.key}`);
    const winner = v.winner ?? outcome?.winner ?? null;
    const settled_by = v.winner ? "vote" : outcome?.winner ? outcome.settled_by : "unsettled";
    kept.set(`${v.pass}|${v.key}`, winner?.cmp ?? null);
    if (!winner && DRIVER_PASS_IDS.includes(v.pass)) disputed.push({ key: v.key, seen: v.candidates.flatMap((c) => c.supporters.map(() => c.cmp)) });
    const fact: ReadingFact = {
      name: v.pass.startsWith("circuit.") ? `circuit.${v.key}` : v.key,
      value: winner ? show(v.key, winner.cmp) : null,
      settled_by,
      votes: { for: winner?.supporters.length ?? 0, of: v.reporters },
      page: v.page,
      feeds_code: feedsCode(v.pass, v.key),
    };
    if (v.contested || !winner || outcome) {
      fact.candidates = v.candidates.map((c) => {
        const run = outcome?.runs.find((r) => r.cmp === c.cmp);
        return { value: show(v.key, c.cmp), supporters: c.supporters, ...(run ? { run: { examples_passed: run.examples_passed, examples_total: run.examples_total, verdict: run.verdict, detail: run.detail } } : {}) };
      });
    }
    if (outcome) fact.decided_by = outcome.decided_by;
    facts.push(fact);
  }

  const grid: ReadingBlock["grid"] = [];
  for (const reading of readings.values()) {
    for (const page of pages) {
      const mine = requests.filter((r) => r.readingId === reading.id && r.pages.some((p) => p.n === page.n));
      let state: CellState = "not shown";
      if (mine.length) {
        state = mine.some((r) => r.ok) ? "read" : "failed";
        for (const [pass, where] of reading.where ?? []) {
          for (const [key, at] of where) {
            if (at.page !== page.n) continue;
            const v = votes.find((x) => x.pass === pass && x.key === key);
            if (!v?.contested) {
              if (state === "read") state = "agrees";
              continue;
            }
            const mineCmp = v.candidates.find((c) => c.supporters.includes(reading.id))?.cmp;
            state = kept.get(`${pass}|${key}`) === mineCmp ? (state === "differs" ? "differs" : "agrees") : "differs";
          }
        }
      }
      grid.push({ page: page.n, reading: reading.id, state });
    }
  }

  const fresh = requests.filter((r) => r.ok && !r.cached);
  const used = requests.filter((r) => r.ok);
  const sum = (items: Request[], pick: (u: Usage) => number) => items.reduce((total, r) => total + (r.usage ? pick(r.usage) : 0), 0);
  const imageKnown = used.length > 0 && used.every((r) => r.usage?.image_tokens !== undefined);
  const settled = { vote: 0, run: 0, unsettled: 0 };
  for (const fact of facts) settled[fact.settled_by]++;
  const failed = requests.filter((r) => !r.ok).length;
  const block: ReadingBlock = {
    backend: config.label,
    provider: config.provider,
    models: backends.map((b) => b.model),
    mode,
    source_url: input.url,
    pages: pages.map((p) => ({ n: p.n, kind: p.kinds[0] ?? "other" })),
    readings: readings.size,
    grid,
    facts,
    stats: {
      pages: pages.length,
      pages_in_document: pdf.pages,
      readings: readings.size,
      requests: requests.length,
      cached_requests: requests.filter((r) => r.cached).length,
      failed_requests: failed,
      image_tokens: imageKnown ? sum(used, (u) => u.image_tokens ?? 0) : null,
      prompt_tokens: sum(used, (u) => u.prompt_tokens),
      completion_tokens: sum(used, (u) => u.completion_tokens),
      tokens_per_second: fresh.length ? Math.round(sum(fresh, (u) => u.prompt_tokens + u.completion_tokens) / Math.max(readingSeconds, 0.001)) : null,
      page_images_per_second: fresh.length ? Number((fresh.reduce((n, r) => n + r.pages.length, 0) / Math.max(readingSeconds, 0.001)).toFixed(2)) : null,
      seconds: Math.round((Date.now() - started) / 100) / 10,
      ...(config.gpu ? { gpu: config.gpu } : {}),
      settled,
      judge_runs: [...judged.values()].reduce((n, o) => n + o.runs.length, 0),
    },
    // Code facts the readings contradict each other on and no run could settle: the kit must not be called proven.
    blocking: facts.filter((f) => f.feeds_code && f.settled_by === "unsettled" && (f.candidates?.length ?? 0) > 1).map((f) => f.name),
    ...(failed ? { note: `${failed} of ${requests.length} reading requests failed` } : {}),
  };

  const stored = storedReadingPath(input.mpn, root);
  mkdirSync(dirname(stored), { recursive: true });
  // The audit part (pointers to places on pages) stays on this machine; only `block` is ever served.
  writeFileSync(
    stored,
    JSON.stringify(
      {
        block,
        audit: {
          pdf_sha256: pdf.sha256,
          finished_at: new Date().toISOString(),
          pointers: [...readings.values()].flatMap((r) => [...(r.where ?? [])].flatMap(([pass, where]) => [...where].map(([key, at]) => ({ reading: r.id, pass, key, page: at.page, pointer: at.pointer })))),
          judged: [...judged].map(([key, outcome]) => ({ key, settled_by: outcome.settled_by, decided_by: outcome.decided_by, runs: outcome.runs })),
          requests: requests.map((r) => ({ question: r.question.id, reading: r.readingId, pages: r.pages.map((p) => p.n), ok: r.ok, cached: r.cached, error: r.error, usage: r.usage })),
        },
      },
      null,
      1,
    ),
  );
  log(`reading wall: ${settled.vote} facts by vote, ${settled.run} by run, ${settled.unsettled} unsettled; ${block.stats.seconds} s`);
  return { agreement: { agreed, disputed }, block, votes, judged };
}
