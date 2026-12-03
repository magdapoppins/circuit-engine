// Driver items: accepted and debited by the route, run here in the background, read back through /items/:id.
import { getDb } from "../db";
import { refund } from "../ledger";
import type { DriverResult, Item, ItemKind, ItemStatus, Verdict } from "../types";
import { runDriver, type DriverRun, type Evidence } from "./run";

export const DRIVER_ITEM_CREDITS = Number(process.env.DRIVER_ITEM_CREDITS) || 20;

export interface DriverInput {
  mpn: string;
  manufacturer?: string;
  datasheet_url?: string;
  target: string;
}

/** What a finished driver item carries on top of the contract's DriverResult. */
export interface DriverOutcome extends DriverResult {
  proven: boolean;
  verdict: string;
  evidence: Evidence | null;
}

type Runner = (mpn: string, options: { manufacturer?: string; datasheetUrl?: string; outRoot?: string }) => Promise<DriverRun>;

const tail = (text: string, max = 6000) => (text.length > max ? `...\n${text.slice(-max)}` : text);

function finish(itemId: string, status: ItemStatus, verdict: Verdict, driver: DriverOutcome) {
  getDb().prepare("UPDATE items SET status = ?, verdict_json = ? WHERE id = ?").run(status, JSON.stringify({ ...verdict, driver }), itemId);
}

/** Runs the pipeline for an item that is already debited. Not proven or failed: the debit is reversed. */
export async function runDriverJob(itemId: string, input: DriverInput, run: Runner = runDriver): Promise<void> {
  getDb().prepare("UPDATE items SET status = 'running' WHERE id = ?").run(itemId);
  const base = { price: null, stock: null, lifecycle: "unknown" as const };
  try {
    const result = await run(input.mpn, { manufacturer: input.manufacturer, datasheetUrl: input.datasheet_url, outRoot: process.env.DRIVER_OUT_DIR });
    const { evidence } = result;
    if (!result.proven) await refund(itemId, evidence.reason);
    finish(
      itemId,
      "done",
      {
        ...base,
        status: result.proven ? "ok" : "unknown",
        reasons: [evidence.verdict, evidence.reason],
        sources: result.spec
          ? [{ url: result.spec.datasheet_url, fetched_at: result.spec.fetched_at, fields: { revision: result.spec.datasheet_revision, facts_agreed: evidence.facts.agreed, facts_disputed: evidence.facts.disputed, worked_examples: evidence.worked_examples } }]
          : [],
        charged: result.proven,
      },
      { target: input.target, compiled: evidence.compiled, compile_log: tail(result.compile_log), files: result.files, proven: result.proven, verdict: evidence.verdict, evidence },
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await refund(itemId, `the run failed: ${message.slice(0, 200)}`).catch((refundError: unknown) => console.error(`refund of ${itemId} failed:`, refundError));
    finish(
      itemId,
      "failed",
      { ...base, status: "unknown", reasons: [`not proven: the run failed (${message.slice(0, 300)})`], sources: [], charged: false },
      { target: input.target, compiled: false, compile_log: "", files: [], proven: false, verdict: "not proven: the run failed", evidence: null },
    );
  }
}

interface ItemRow {
  id: string;
  kind: ItemKind;
  input_json: string;
  status: ItemStatus;
  verdict_json: string | null;
  created_at: string;
}

/** The item as the API returns it; null for an unknown id or another customer's item. */
export function readItem(itemId: string, customerId: string): Item | null {
  const row = getDb().prepare("SELECT id, kind, input_json, status, verdict_json, created_at FROM items WHERE id = ? AND customer_id = ?").get(itemId, customerId) as ItemRow | undefined;
  if (!row) return null;
  const stored = row.verdict_json ? (JSON.parse(row.verdict_json) as Verdict & { driver?: DriverOutcome }) : null;
  const { driver = null, ...verdict } = stored ?? {};
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    input: JSON.parse(row.input_json) as Record<string, unknown>,
    verdict: stored ? (verdict as Verdict) : null,
    driver: row.kind === "driver" ? driver : undefined,
    created_at: row.created_at,
  };
}
