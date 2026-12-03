// Background kit jobs for the HTTP route. No billing here (another part of the product owns the ledger):
// a job only says proven true/false. Jobs live in memory and in out/kit-jobs/<id>.json so a poll after a
// dev-server reload still finds the result. A job file that says "running" under a process that no longer
// exists is a lost job (the server restarted mid-run): billing.ts reverses its debit.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runKit, type GatePart, type KitGate, type KitRun, type Mutation } from "./kit";

export interface KitJob {
  id: string;
  status: "running" | "done" | "error";
  mpn: string;
  mutate: Mutation | null;
  created_at: string;
  finished_at: string | null;
  /** Last progress lines, newest last. */
  progress: string[];
  proven: boolean | null;
  verdict: string | null;
  error: string | null;
  result: KitRun | null;
  /** Gate parts decided so far, while the job runs. */
  gate: Partial<Record<keyof KitGate, GatePart>>;
  /** The circuit as this job runs it (after a mutation), known as soon as the job starts on a stored kit. */
  svg: string | null;
  mutation_applied: string | null;
  /** True when the kit (facts, circuit, driver) was generated earlier and only the gates run now. */
  cached: boolean | null;
  generated_at: string | null;
  /** The server process running the job; a running job whose process is gone was lost. */
  runner_pid?: number | null;
  /** When the finished job was first read by its customer. Until then a repeated request gets this job, not a new debit. */
  delivered_at?: string | null;
}

export interface JobHooks {
  /** Use this id instead of a new one (the ledger's item id). */
  id?: string;
  /** Called once when the run has ended, before the job is saved as done or error. */
  onFinish?: (job: KitJob) => void | Promise<void>;
}

const store = ((globalThis as { __kitJobs?: Map<string, KitJob> }).__kitJobs ??= new Map<string, KitJob>());
/** Ids of the jobs whose run is going on in this process. */
const live = ((globalThis as { __kitLive?: Set<string> }).__kitLive ??= new Set<string>());
const dir = () => join(process.env.KIT_OUT_ROOT || join(process.cwd(), "out"), "kit-jobs");
const ID = /^kit_[a-f0-9]{16}$/;

function save(job: KitJob) {
  store.set(job.id, job);
  try {
    mkdirSync(dir(), { recursive: true });
    writeFileSync(join(dir(), `${job.id}.json`), JSON.stringify(job));
  } catch {
    // the in-memory copy still answers polls
  }
}

export function readKitJob(id: string): KitJob | null {
  if (!ID.test(id)) return null;
  const live = store.get(id);
  if (live) return live;
  const path = join(dir(), `${id}.json`);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as KitJob) : null;
}

export const newKitJobId = () => `kit_${randomBytes(8).toString("hex")}`;

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Is somebody still running this job: this process, or another live server process that wrote the job file? */
export function kitJobAlive(job: KitJob): boolean {
  if (job.status !== "running") return false;
  if (live.has(job.id)) return true;
  if (typeof job.runner_pid === "number") return job.runner_pid !== process.pid && pidAlive(job.runner_pid);
  // A job file from before runner_pid existed: give its server a quarter of an hour.
  return Date.now() - Date.parse(job.created_at) < 15 * 60_000;
}

/** Close a job nobody is running any more as an error. `known` describes it when no job file was ever written. */
export function failLostKitJob(id: string, reason: string, known: { mpn: string; mutate?: Mutation | null; created_at?: string }): KitJob {
  const earlier = readKitJob(id);
  const job: KitJob = {
    id, mpn: known.mpn, mutate: known.mutate ?? null, created_at: known.created_at ?? new Date().toISOString(), progress: [], verdict: null, result: null,
    gate: {}, svg: null, mutation_applied: null, cached: null, generated_at: null, runner_pid: null,
    ...earlier,
    status: "error", finished_at: new Date().toISOString(), proven: false, error: reason,
  };
  save(job);
  return job;
}

/** The customer has the finished job's answer now. */
export function markKitJobDelivered(id: string): void {
  const job = readKitJob(id);
  if (job && job.status !== "running" && !job.delivered_at) save({ ...job, delivered_at: new Date().toISOString() });
}

export function startKitJob(input: { mpn: string; mutate?: Mutation; datasheetUrl?: string; fresh?: boolean }, run: typeof runKit = runKit, hooks: JobHooks = {}): KitJob {
  const job: KitJob = {
    id: hooks.id ?? newKitJobId(), status: "running", mpn: input.mpn, mutate: input.mutate ?? null,
    created_at: new Date().toISOString(), finished_at: null, progress: [], proven: null, verdict: null, error: null, result: null,
    gate: {}, svg: null, mutation_applied: null, cached: null, generated_at: null, runner_pid: process.pid, delivered_at: null,
  };
  save(job);
  live.add(job.id);
  const outRoot = process.env.KIT_OUT_ROOT ? join(process.env.KIT_OUT_ROOT, "kit") : undefined;
  void run(input.mpn, { mutate: input.mutate, datasheetUrl: input.datasheetUrl, fresh: input.fresh, outRoot, workId: job.id,
    log: (line) => {
      if (line.startsWith("[stage] ")) {
        if (process.env.FIRSTACK_STAGE_LOG === "1") console.info(`kit ${job.id}: ${line}`);
      } else job.progress = [...job.progress.slice(-30), line];
    },
    onProgress: (event) => {
      if (event.kind === "gate") job.gate = { ...job.gate, [event.gate]: { pass: event.pass, reason: event.reason } };
      else Object.assign(job, { svg: event.svg, mutation_applied: event.mutation_applied, cached: event.cached, generated_at: event.generated_at });
    },
  })
    .then((result): KitJob => {
      // A break that changed nothing ran the unbroken kit: that is not an answer to the request, proven or not.
      const stopped = !result.proven && result.evidence.stopped_early?.stage === "error" && !!result.evidence.cannot_judge;
      if (input.mutate && result.evidence.mutation_applied === null && !stopped) throw new Error(`the break ${input.mutate} does not apply to ${input.mpn}; the unbroken kit is not run in its place`);
      return { ...job, status: "done", finished_at: new Date().toISOString(), proven: result.proven, verdict: result.evidence.verdict, result };
    })
    .catch((error: unknown): KitJob => ({ ...job, status: "error", finished_at: new Date().toISOString(), proven: false, error: error instanceof Error ? error.message : String(error) }))
    // onFinish (the ledger's reversal) runs before the job reads as finished, so a poll that sees "done" also sees the money settled.
    .then(async (finished) => {
      try {
        await hooks.onFinish?.(finished);
      } catch (error) {
        console.error(`kit job ${job.id}: onFinish failed:`, error);
      }
      live.delete(job.id);
      save(finished);
    });
  return job;
}
