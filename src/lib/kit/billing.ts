// Pay only if proven, for kit runs: one debit when the run is accepted (the job id is the ledger's item id),
// reversed when the run is not proven or throws. The kit code itself (kit.ts, job.ts) knows nothing of money.
import { createHash } from "node:crypto";
import { getDb } from "../db";
import { KIT_RUN_CREDITS, refund } from "../ledger";
import { failLostKitJob, kitJobAlive, readKitJob, type KitJob } from "./job";
import { isMutation, normaliseMpn, type KitRun, type Mutation, type StoredKit } from "./kit";

// One price for a kit run (generation on first use, or the gates on a stored kit): the ledger's constant.
export { KIT_RUN_CREDITS };

/** Why a run was not proven, in the gate's own words: the first gate part that failed, else the run's error. */
export function failureCause(job: KitJob): string {
  const gate = job.result?.gate;
  const failed = gate ? [gate.compile, gate.checks, gate.firstContact, gate.examples].find((part) => part && !part.pass) : undefined;
  return (failed?.reason || job.error || job.verdict || "not proven").slice(0, 300);
}

/** A stable job id for a customer's retry key, so a repeated request is the same run and the same debit. */
export const retryJobId = (customerId: string, key: string) => `kit_${createHash("sha256").update(`${customerId}\n${key}`).digest("hex").slice(0, 16)}`;

export interface KitLedger {
  credits: number;
  debit_tx: string | null;
  reverse_tx: string | null;
  reversed: boolean;
}

export function kitLedger(itemId: string): KitLedger {
  const rows = getDb().prepare("SELECT kind, amount, creem_tx_id FROM ledger WHERE item_id = ?").all(itemId) as { kind: string; amount: number; creem_tx_id: string | null }[];
  const debit = rows.find((r) => r.kind === "debit");
  const reverse = rows.find((r) => r.kind === "reverse");
  return { credits: debit?.amount ?? KIT_RUN_CREDITS, debit_tx: debit?.creem_tx_id ?? null, reverse_tx: reverse?.creem_tx_id ?? null, reversed: !!reverse };
}

export const kitOwner = (itemId: string): string | null =>
  (getDb().prepare("SELECT customer_id FROM items WHERE id = ?").get(itemId) as { customer_id: string } | undefined)?.customer_id ?? null;

/** After the job: keep the debit when proven, reverse it otherwise, and close the item row. */
export async function settleKitJob(job: KitJob): Promise<void> {
  const proven = job.status === "done" && job.proven === true;
  if (!proven) await refund(job.id, failureCause(job));
  getDb()
    .prepare("UPDATE items SET status = ?, verdict_json = ? WHERE id = ?")
    .run(proven ? "done" : "failed", JSON.stringify({ status: proven ? "ok" : "unknown", reasons: [job.verdict ?? job.error ?? "not proven"], charged: proven }), job.id);
}

// ---------- one run per request, however often it is sent ----------

const inputJson = (mpn: string, mutate?: Mutation | null) => JSON.stringify({ mpn, ...(mutate ? { mutate } : {}) });

/** What a kit run's item row stores as its input (the route passes this to `charge`). */
export const kitInput = (mpn: string, mutate?: Mutation | null) => JSON.parse(inputJson(mpn, mutate)) as { mpn: string; mutate?: Mutation };

/**
 * The job a repeated POST without a retry key should get instead of a new debit: this customer's newest run of
 * the same part and break when it is still running, or finished proven (debit kept) and never read by them.
 */
export function reusableKitJob(customerId: string, mpn: string, mutate?: Mutation | null): KitJob | null {
  const row = getDb()
    .prepare("SELECT id FROM items WHERE customer_id = ? AND kind = 'kit' AND input_json = ? ORDER BY created_at DESC, rowid DESC LIMIT 1")
    .get(customerId, inputJson(mpn, mutate)) as { id: string } | undefined;
  const job = row ? readKitJob(row.id) : null;
  if (!job) return null;
  if (job.status === "running") return kitJobAlive(job) ? job : null;
  const ledger = kitLedger(job.id);
  return job.status === "done" && job.proven === true && !job.delivered_at && !!ledger.debit_tx && !ledger.reversed ? job : null;
}

export const INTERRUPTED = "the run was interrupted before it finished (the server restarted); not proven, not charged";

/**
 * Settle every kit run the ledger still shows as running although nobody runs it: a job lost with its server
 * process is closed as an error and its debit reversed; a finished job whose settling failed is settled again.
 * Called when the kit routes load and on each of their requests. Returns the ids it closed.
 */
export function sweepStaleKitJobs(): Promise<string[]> {
  const state = globalThis as { __kitSweep?: Promise<string[]> };
  return (state.__kitSweep ??= sweep().finally(() => {
    delete state.__kitSweep;
  }));
}

async function sweep(): Promise<string[]> {
  const rows = getDb().prepare("SELECT id, input_json, created_at FROM items WHERE kind = 'kit' AND status = 'running'").all() as { id: string; input_json: string; created_at: string }[];
  const closed: string[] = [];
  for (const row of rows) {
    let job = readKitJob(row.id);
    if (job && kitJobAlive(job)) continue;
    // Debited a moment ago and the job not yet written: the POST that owns it is between the two steps.
    if (!job && Date.now() - Date.parse(row.created_at) < 15_000) continue;
    try {
      if (!job || job.status === "running") {
        const input = JSON.parse(row.input_json) as { mpn?: unknown; mutate?: unknown };
        job = failLostKitJob(row.id, INTERRUPTED, { mpn: typeof input.mpn === "string" ? input.mpn : "", mutate: isMutation(input.mutate) ? input.mutate : null, created_at: row.created_at });
      }
      await settleKitJob(job);
      closed.push(row.id);
    } catch (error) {
      console.error(`kit sweep: ${row.id} not settled:`, error);
    }
  }
  return closed;
}

// ---------- who gets the files ----------

/** Has this customer a kept debit (a proven run, not reversed) for the part? Only then are its files theirs. */
export function hasKeptDebit(customerId: string, mpn: string): boolean {
  const rows = getDb()
    .prepare(
      `SELECT i.input_json FROM items i
       WHERE i.customer_id = ? AND i.kind = 'kit' AND i.status = 'done' AND i.charged = 1
         AND EXISTS (SELECT 1 FROM ledger d WHERE d.item_id = i.id AND d.kind = 'debit')
         AND NOT EXISTS (SELECT 1 FROM ledger r WHERE r.item_id = i.id AND r.kind = 'reverse')`,
    )
    .all(customerId) as { input_json: string }[];
  const wanted = normaliseMpn(mpn);
  return rows.some((row) => {
    try {
      const input = JSON.parse(row.input_json) as { mpn?: unknown };
      return typeof input.mpn === "string" && normaliseMpn(input.mpn) === wanted;
    } catch {
      return false;
    }
  });
}

export const RELEASE_NOTE = `The driver files and the atopile source are released to a customer with a proven, charged run of this part (${KIT_RUN_CREDITS} credits; POST /api/v1/kit).`;
const EXCERPT_NOTE = "(excerpt of a draft that was not proven; the files are released with a proven, charged run)";

function excerpt(content: string): string {
  const head = content.split("\n").slice(0, 8).join("\n").slice(0, 400);
  return head.length < content.length ? `${head}\n... ${EXCERPT_NOTE}` : content;
}

/** The stored kit for somebody who has not paid for the part: facts, drawing and verdict; file names without content. */
export function withheldKit(kit: StoredKit) {
  return { ...kit, ato: null, driver: { files: kit.driver.files.map((file) => ({ path: file.path, withheld: true })) }, files_released: false, release_note: RELEASE_NOTE };
}

/**
 * The answer as the API sends it: without what we paid the datasheet provider or how long it took (`keenable_usd`,
 * `keenable_cost_usd`, `cost_usd`, `latency_ms`, and the driver evidence's `keenable` cost block). Its terms forbid publishing such figures; the evidence files on disk keep them.
 */
const PROVIDER_FIGURES = new Set(["keenable_usd", "keenable_cost_usd", "cost_usd", "latency_ms"]);

export function withoutProviderCost<T>(value: T): T {
  if (Array.isArray(value)) return value.map(withoutProviderCost) as T;
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, child]) => !PROVIDER_FIGURES.has(key) && !(key === "keenable" && child && typeof child === "object" && "usd" in child))
      .map(([key, child]) => [key, withoutProviderCost(child)]),
  ) as T;
}

/** A run's result without its files: each driver file and the atopile source cut to a short excerpt. */
export function excerptRun(run: KitRun): KitRun {
  return {
    ...run,
    ato: run.ato === null ? null : excerpt(run.ato),
    driver: { ...run.driver, files: run.driver.files.map((file) => ({ path: file.path, content: excerpt(file.content), excerpt: true })) },
  };
}

/** The job as its customer may read it, and whether the files in it are whole. */
export function releasedJob(job: KitJob, customerId: string): { job: KitJob; files_released: boolean } {
  if (!job.result) return { job, files_released: false };
  const ledger = kitLedger(job.id);
  const kept = job.status === "done" && job.proven === true && !!ledger.debit_tx && !ledger.reversed;
  const released = kept || hasKeptDebit(customerId, job.mpn);
  return { job: released ? job : { ...job, result: excerptRun(job.result) }, files_released: released };
}
