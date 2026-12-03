// Local batch only: pnpm exec tsx scripts/fleet.ts parts.txt [--state-dir out/fleet]
//   [--concurrency 3] [--summary docs/fleet/results.json] [--resume-after-team-limit]
// A batch directory is a spend ledger, not a cache: do not delete it to retry a part.
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync,
  realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { isAbsolute, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_LLM_CMD, type Generate } from "../src/lib/driver/generate";
import { DEFAULT_LLM_TIMEOUT_MS } from "../src/lib/driver/llm-api";
import { eligiblePartNumber, factsRefusal } from "../src/lib/kit/eligibility";
import { runKit, type KitGate, type KitRun } from "../src/lib/kit/kit";

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const MAX_DISPATCHES = 24;
const USD_MICROS = 1_000_000;
const BUDGET = 3 * USD_MICROS;
const TEAM_LIMIT = "team-limit";
const PROGRESS = "progress.json";
const GATES = ["firstContact", "compile", "checks", "examples"] as const;
const RESULTS = ["proven", "not_proven", "not_eligible", "team_limit", "error", "interrupted"] as const;
type Refusal = NonNullable<Awaited<ReturnType<typeof factsRefusal>>>;
type Result = {
  status: typeof RESULTS[number];
  proven: boolean | null;
  first_failing_gate: keyof KitGate | null;
  not_eligible: Refusal | null;
  wall_seconds: number | null;
  mutation_score: { rejected: number; planted: number } | null;
  datasheet_revision: string | null;
};
type Meter = { micros: number; pending: number; unknown: number };
type Attempt = { mpn: string; workdir: string; meter: Meter; result: Result | null };
const emptyMeter = (): Meter => ({ micros: 0, pending: 0, unknown: 0 });
type Progress = {
  version: 1;
  attempts: Attempt[];
  keenable: { cumulative_usd: number; pending_calls: number; unmetered_calls: number };
};
type Input = { mpn: string; eligible: boolean };

export function parseParts(text: string): Input[] {
  const seen = new Set<string>();
  return text.split(/\r?\n/).flatMap<Input>((line, i) => {
    const value = line.split("#", 1)[0].trim();
    if (!value) return [];
    const mpn = eligiblePartNumber(value);
    if (!mpn) return [{ mpn: `line ${i + 1}`, eligible: false }];
    if (seen.has(mpn)) return [];
    seen.add(mpn);
    return [{ mpn, eligible: true }];
  });
}

// A clean environment also prevents pnpm/npm and Node startup overrides. Keenable authentication, if
// supplied by the operator, goes only to the kit process; never to the model process or a file we write.
export function kitEnvironment(parent: NodeJS.ProcessEnv, forKeenable = true): NodeJS.ProcessEnv {
  const { HOME } = parent;
  if (!HOME || !isAbsolute(HOME)) throw new Error("An absolute HOME is required for the team seat.");
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production", HOME, CLAUDE_CONFIG_DIR: join(HOME, ".claude-team") };
  for (const key of ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "USER", "LOGNAME", "PLATFORMIO_CORE_DIR"]) {
    if (parent[key] !== undefined) env[key] = parent[key];
  }
  if (forKeenable && parent.KEENABLE_API_KEY) env.KEENABLE_API_KEY = parent.KEENABLE_API_KEY;
  return env;
}

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeJson(path: string, value: unknown) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temp, "wx", 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temp, path);
    syncDirectory(dirname(path));
  } finally { rmSync(temp, { force: true }); }
}

const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" ? value as Record<string, unknown> : null;
function optionalJson(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Could not read fleet file: ${path.split(sep).at(-1)}`);
  }
}

function isMeter(value: unknown): value is Meter {
  const meter = object(value);
  return !!meter && count(meter.micros) && count(meter.pending) && count(meter.unknown);
}

function readProgress(root: string): Progress {
  const raw = optionalJson(join(root, PROGRESS));
  const empty: Progress = { version: 1, attempts: [], keenable: { cumulative_usd: 0, pending_calls: 0, unmetered_calls: 0 } };
  if (raw === undefined) return empty;
  const state = object(raw);
  if (state?.version !== 1 || !Array.isArray(state.attempts) || state.attempts.length > MAX_DISPATCHES) throw new Error("Invalid fleet progress; refusing dispatch.");
  const parts = new Set<string>();
  const dirs = new Set<string>();
  for (const entry of state.attempts) {
    if (!entry || typeof entry.mpn !== "string" || eligiblePartNumber(entry.mpn) !== entry.mpn || parts.has(entry.mpn)
      || typeof entry.workdir !== "string" || !/^part-[a-zA-Z0-9]{6}$/.test(entry.workdir) || dirs.has(entry.workdir)
      || !isMeter(entry.meter) || (entry.result !== null && !isResult(entry.result))) {
      throw new Error("Invalid fleet attempt; refusing dispatch.");
    }
    parts.add(entry.mpn);
    dirs.add(entry.workdir);
  }
  const spend = object(state.keenable);
  if (!spend || !count(Math.round(Number(spend.cumulative_usd) * USD_MICROS)) || !count(spend.pending_calls) || !count(spend.unmetered_calls)) {
    throw new Error("Invalid fleet budget; refusing dispatch.");
  }
  return state as Progress;
}

function readMeter(dir: string): Meter | undefined {
  const value = optionalJson(join(dir, "meter.json"));
  if (value === undefined) return undefined;
  if (!isMeter(value)) throw new Error("Invalid fleet meter; refusing dispatch.");
  return value;
}

/** Count each actual vendor response, including identity and eligibility reads omitted by KitEvidence. */
export function responseMicros(value: unknown): number | null {
  const body = object(value);
  const sum = (record: unknown) => {
    const cost = object(object(object(record)?.usage)?.cost);
    if (!cost || typeof cost.amount !== "number" || (cost.currency != null && cost.currency !== "USD")) return null;
    const micros = Math.ceil(cost.amount * USD_MICROS);
    return cost.amount >= 0 && count(micros) ? micros : null;
  };
  const total = sum(body);
  if (total !== null) return total; // a response-level total and its per-result breakdown must not both be counted
  if (!Array.isArray(body?.results)) return null;
  const amounts = body.results.map(sum).filter((n): n is number => n !== null);
  return amounts.length ? amounts.reduce((a, b) => a + b, 0) : null;
}

function meterFetch(dir: string, fetcher: typeof fetch): typeof fetch {
  const meter = readMeter(dir) ?? emptyMeter();
  const save = () => writeJson(join(dir, "meter.json"), meter);
  let nextCall = 0;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.port === "3100") throw new Error("Fleet must not use the running app.");
    if (url.origin !== "https://api.keenable.ai") return fetcher(input, init);
    // Three live workers share the team's service quota with the demo.
    const slot = Math.max(Date.now(), nextCall);
    nextCall = slot + 1050;
    await delay(Math.max(0, slot - Date.now()));
    ++meter.pending;
    save(); // a crash after a request might have incurred spend even if no response made it back
    let micros: number | null = null;
    try {
      // Do not allow service redirects to forward credentials or reach the running app.
      const response = await fetcher(input, { ...init, redirect: "error" });
      // Read once, recording the cost before handing the original payload to requestJson.
      const text = await response.text();
      try { micros = responseMicros(JSON.parse(text)); } catch { /* malformed response */ }
      return new Response(text || null, { status: response.status, headers: response.headers });
    } finally {
      --meter.pending;
      if (micros === null) ++meter.unknown;
      else meter.micros += micros;
      save();
    }
  };
}

export function isTeamLimit(text: string): boolean {
  return /(?:\b(?:you(?:['’]ve| have) )?(?:hit|reached|exceeded) (?:your|the|this team(?:['’]s)?) [^\n]{0,40}\blimit\b|\b(?:usage|rate|session|weekly|team) limit (?:reached|exceeded|hit)\b|\brate_limit_error\b|\b429\b[^\n]*\brate.?limit\b)/i.test(text);
}

function teamGenerator(root: string, dir: string, onLimit: () => void): Generate {
  const marker = join(root, TEAM_LIMIT);
  const cwd = join(dir, "generator");
  mkdirSync(cwd, { mode: 0o700 });
  const env = kitEnvironment(process.env, false);
  const limit = () => {
    onLimit();
    // Persist the stop immediately, not when this kit finishes running its remaining gates.
    if (!existsSync(marker)) writeJson(marker, true);
    throw new Error("Team seat limit reached");
  };
  return async (prompt) => {
    if (existsSync(marker)) return limit();
    const child = exec("sh", ["-c", `exec ${DEFAULT_LLM_CMD}`], {
      cwd, env, timeout: DEFAULT_LLM_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024,
    });
    child.child.stdin?.on("error", () => {});
    child.child.stdin?.end(prompt);
    const { stdout, stderr } = await child.catch((error: { stdout?: string; stderr?: string }) => {
      if (isTeamLimit(`${error.stdout ?? ""}\n${error.stderr ?? ""}`)) return limit();
      throw new Error("Team generator failed"); // do not persist provider stdout/stderr in kit logs
    });
    if (isTeamLimit(stderr) || (!stdout.includes("```") && isTeamLimit(stdout.slice(0, 1000)))) return limit();
    if (!stdout.trim()) throw new Error("No generator output");
    return stdout;
  };
}

const blank = (status: Result["status"], wall_seconds: number | null = null): Result => ({
  status, proven: null, first_failing_gate: null, not_eligible: null, wall_seconds, mutation_score: null, datasheet_revision: null,
});

// Revision identifiers are free-text extraction fields. Only allow short, single-line revision labels out.
function revisionLabel(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9 ._,()\-/–]{0,79}$/.test(value) ? value : null;
}

export function resultFromKit(run: KitRun, wall_seconds: number, refusal: Refusal | null): Result {
  const score = run.evidence.strength?.mutation_score;
  return {
    status: refusal ? "not_eligible" : run.proven ? "proven" : "not_proven",
    proven: refusal ? false : run.proven,
    first_failing_gate: run.evidence.failed[0]?.gate ?? null,
    not_eligible: refusal,
    wall_seconds,
    mutation_score: score ? { rejected: score.rejected, planted: score.planted } : null,
    datasheet_revision: revisionLabel(run.evidence.strength?.datasheet_read.read_revision)
      ?? revisionLabel(run.facts.driver?.datasheet_revision),
  };
}

async function runChild(mpn: string) {
  if (eligiblePartNumber(mpn) !== mpn || process.env.CLAUDE_CONFIG_DIR !== kitEnvironment(process.env).CLAUDE_CONFIG_DIR) {
    throw new Error("Invalid fleet child arguments or seat configuration.");
  }
  const dir = process.cwd();
  const root = dirname(dir);
  globalThis.fetch = meterFetch(dir, globalThis.fetch);
  const started = Date.now();
  const seconds = () => (Date.now() - started) / 1000;
  let limited = existsSync(join(root, TEAM_LIMIT));
  let result: Result;
  if (limited) result = blank("team_limit", seconds());
  else {
    try {
      const generate = teamGenerator(root, dir, () => { limited = true; });
      const run = await runKit(mpn, { fresh: true, outRoot: join(dir, "kit"), generate });
      // Fresh CLI kits do not go through the API. Apply the same typed facts refusal locally, reusing
      // the extracted spec (no second kit generation); absence of a readable spec is a kit failure.
      const refusal = run.facts.driver && await factsRefusal(run.facts.driver);
      result = resultFromKit(run, seconds(), refusal);
      if (!result.proven && !refusal && limited) result.status = "team_limit";
    } catch {
      result = blank(limited ? "team_limit" : "error", seconds());
    }
  }
  writeJson(join(dir, "result.json"), result);
}

function dispatch(mpn: string, cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  // The root package's `pnpm kit` loads .env.local. Use a private manifest with the same kit engine,
  // forcing fresh output and the team generator in runChild instead of reloading project secrets.
  const quote = (arg: string) => `'${arg.replaceAll("'", "'\\''")}'`;
  writeJson(join(cwd, "package.json"), { private: true, scripts: { kit: `${quote(tsx)} ${quote(script)} --kit-child` } });
  return new Promise((ok, fail) => {
    const child = spawn("pnpm", ["run", "kit", mpn], { cwd, env, stdio: "ignore" });
    child.once("error", fail);
    child.once("close", code => code === 0 ? ok() : fail(new Error("kit process failed")));
  });
}

function isResult(raw: unknown): raw is Result {
  const result = object(raw);
  return !!result && RESULTS.includes(result.status as Result["status"])
    && (result.proven === null || typeof result.proven === "boolean")
    && (result.first_failing_gate === null || GATES.includes(result.first_failing_gate as keyof KitGate))
    && (result.wall_seconds === null || (typeof result.wall_seconds === "number" && Number.isFinite(result.wall_seconds) && result.wall_seconds >= 0));
}

function readResult(dir: string): Result | null {
  const raw = optionalJson(join(dir, "result.json"));
  if (raw === undefined) return null;
  if (!isResult(raw)) throw new Error("Invalid fleet result.");
  return raw;
}

type Options = {
  stateDir: string;
  concurrency?: number;
  resumeAfterTeamLimit?: boolean;
  env?: NodeJS.ProcessEnv;
  dispatch?: typeof dispatch;
};

export async function runFleet(parts: Input[], options: Options) {
  const concurrency = options.concurrency ?? 3;
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_DISPATCHES) throw new Error("Concurrency must be an integer from 1 to 24.");
  const env = kitEnvironment(options.env ?? process.env);
  const root = resolve(options.stateDir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid?.()) throw new Error("Use an owner-only fleet state directory (mode 0700, not a symlink).");
  const lock = join(root, "fleet.lock");
  try { mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Fleet state is locked. After a crash, confirm the runner and its children are gone before removing the empty fleet.lock directory.");
    throw error;
  }
  try {
    const state = readProgress(root);
    const marker = join(root, TEAM_LIMIT);
    const refresh = () => {
      const total = emptyMeter();
      for (const attempt of state.attempts) {
        const meter = readMeter(join(root, attempt.workdir));
        if (meter) {
          if (meter.micros < attempt.meter.micros || meter.unknown < attempt.meter.unknown) throw new Error("Fleet meter moved backwards; refusing dispatch.");
          attempt.meter = meter;
        }
        total.micros += attempt.meter.micros;
        total.pending += attempt.meter.pending;
        total.unknown += attempt.meter.unknown;
      }
      state.keenable.cumulative_usd = total.micros / USD_MICROS;
      state.keenable.pending_calls = total.pending;
      state.keenable.unmetered_calls = total.unknown;
    };
    const save = () => { refresh(); writeJson(join(root, PROGRESS), state); };
    for (const attempt of state.attempts) {
      if (attempt.result === null) attempt.result = readResult(join(root, attempt.workdir)) ?? blank("interrupted");
    }
    save();
    if (options.resumeAfterTeamLimit) rmSync(marker, { force: true });
    const started = new Set(state.attempts.map(a => a.mpn));
    const queue = [...new Set(parts.filter(p => p.eligible).map(p => p.mpn))].filter(mpn => !started.has(mpn));
    const stalePending = state.keenable.pending_calls; // unknown spend from a crashed request, not just live in-flight work
    let fatal: unknown;
    const responseBudget = () => state.keenable.cumulative_usd + 0.004 * (state.keenable.unmetered_calls + state.keenable.pending_calls);
    const stop = () => existsSync(marker) ? "team_limit"
      : responseBudget() >= BUDGET / USD_MICROS ? "budget"
      : stalePending ? "unreconciled_spend"
      : state.attempts.length >= MAX_DISPATCHES ? "dispatch_cap" : null;
    if (!options.dispatch && queue.length && !stop()) {
      if (!existsSync(tsx)) throw new Error("This checkout needs its existing pnpm dependencies (tsx).");
      if (!env.KEENABLE_API_KEY) throw new Error("Supply Keenable authentication in the operator environment; fleet does not load .env.local.");
      if (!existsSync(env.CLAUDE_CONFIG_DIR!)) throw new Error("The team seat config directory is missing.");
    }
    async function worker() {
      try {
        while (!fatal && queue.length) {
          refresh(); // includes reported usage of all children, not just children that have finished
          if (stop()) break;
          const mpn = queue.shift()!;
          const dir = mkdtempSync(join(root, "part-"));
          const attempt: Attempt = { mpn, workdir: relative(root, dir), meter: emptyMeter(), result: null };
          state.attempts.push(attempt);
          save(); // reserve a lifetime dispatch before starting anything that could spend
          const startedAt = Date.now();
          try { await (options.dispatch ?? dispatch)(mpn, dir, env); }
          catch { /* Prefer a committed child result, even if the subprocess failed afterwards. */ }
          const wall = (Date.now() - startedAt) / 1000;
          attempt.result = readResult(dir) ?? blank("error", wall);
          attempt.result.wall_seconds = wall;
          if (attempt.result.status === "team_limit" && !existsSync(marker)) writeJson(marker, true);
          save();
        }
      } catch (error) { fatal = error; }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    if (fatal) throw fatal;
    save();
    return makeSummary(parts, state, stop());
  } finally { rmSync(lock, { recursive: true }); }
}

function makeSummary(parts: Input[], state: Progress, stop: string | null) {
  const results = new Map(state.attempts.map(a => [a.mpn, a.result]));
  return {
    version: 1,
    stop,
    dispatches: state.attempts.length,
    rows: parts.map(({ mpn, eligible }) => {
      const result = eligible ? results.get(mpn) : blank("not_eligible");
      const gate = result?.first_failing_gate;
      const score = result?.mutation_score;
      return {
        part: mpn,
        status: result?.status ?? "pending",
        proven: result?.proven ?? null,
        first_failing_gate: gate && GATES.includes(gate) ? gate : null,
        wall_seconds: result?.wall_seconds ?? null,
        mutation_score: score && count(score.rejected) && count(score.planted) ? { rejected: score.rejected, planted: score.planted } : null,
        datasheet_revision: revisionLabel(result?.datasheet_revision),
      };
    }),
  };
}

const usage = "Usage: pnpm exec tsx scripts/fleet.ts PARTS.txt [--state-dir out/fleet] [--concurrency 3] [--summary PATH] [--resume-after-team-limit]";
async function main(args: string[]) {
  if (args[0] === "--kit-child" && args.length === 2) return runChild(args[1]);
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) { console.log(usage); return; }
  const input = args.shift();
  if (!input || input.startsWith("--")) throw new Error(usage);
  const options: Options = { stateDir: "out/fleet" };
  let summaryPath: string | undefined;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--resume-after-team-limit") { options.resumeAfterTeamLimit = true; continue; }
    const value = args.shift();
    if (!value || value.startsWith("--")) throw new Error(usage);
    if (flag === "--state-dir") options.stateDir = value;
    else if (flag === "--concurrency") options.concurrency = Number(value);
    else if (flag === "--summary") summaryPath = resolve(value);
    else throw new Error(usage);
  }
  const parts = parseParts(readFileSync(input, "utf8"));
  if (summaryPath) {
    // Do not let a summary replace the input, lock, progress, or any of the private receipts.
    const rel = relative(resolve(options.stateDir), summaryPath);
    const insideState = rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
    if (insideState || summaryPath === realpathSync(input) || summaryPath === resolve(input)) throw new Error("Summary must be separate from the input and state directory.");
  }
  const summary = await runFleet(parts, options);
  console.table(summary.rows.map(r => ({
    Part: r.part, Result: r.status, "First failing gate": r.first_failing_gate ?? "—", Seconds: r.wall_seconds ?? "—",
    "Mutants rejected": r.mutation_score ? `${r.mutation_score.rejected}/${r.mutation_score.planted}` : "—",
    "Datasheet revision": r.datasheet_revision ?? "—",
  })));
  console.log(`${summary.dispatches}/${MAX_DISPATCHES} dispatches used${summary.stop ? `; stopped: ${summary.stop}` : ""}.`);
  if (summaryPath) {
    mkdirSync(dirname(summaryPath), { recursive: true });
    writeJson(summaryPath, summary);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  void main(process.argv.slice(2)).catch(error => {
    console.error(error instanceof Error ? error.message : "Fleet failed.");
    process.exitCode = 1;
  });
}
