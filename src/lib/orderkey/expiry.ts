// Expiry: when the datasheet page a part's facts were read from changes (a Keenable Monitor run, recorded by
// history/monitors.ts from its webhook or its poll), every active key whose design uses that part gets its stored
// check run again against the facts held now. `no_contact` revokes the key. `cannot_judge` or a crash keeps it and
// says so: a key is not taken away on a run that proved nothing. Re-runs are not charged.
import { rmSync } from "node:fs";
import { checkWorkDir } from "../check/api";
import { runCheck, type CheckResult } from "../check/check";
import { getDb, type Db } from "../db";
import { activeKeys, orderKeyDb, revokeKey, type StoredInput } from "./keys";

const norm = (name: string) => name.toUpperCase().replace(/[^A-Z0-9]/g, "");
/** "TMP117AIDRVR" on the board and a watch on kit "TMP117" are the same part (as in check/facts.ts). */
const samePart = (a: string, b: string) => { const x = norm(a); const y = norm(b); return x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)); };

export interface RerunOutcome {
  key_id: string;
  design_hash: string;
  verdict: CheckResult["verdict"] | "error";
  revoked: boolean;
  summary: string;
}

export interface ExpiryOptions {
  db?: Db;
  run?: typeof runCheck;
  kitRoot?: string;
  /** True when the change was staged by us for a demonstration: every reason then says "staged revision". */
  staged?: boolean;
  /** Only keys issued before this moment (ISO) are re-run: a key issued after the change already saw it. */
  before?: string;
  /** What changed, for the revocation reason. */
  cause?: string;
}

/** Re-run the stored check of every active key whose design uses the part; revoke on no_contact. */
export async function recheckPart(mpn: string, options: ExpiryOptions = {}): Promise<RerunOutcome[]> {
  const db = options.db ?? getDb();
  const run = options.run ?? runCheck;
  const label = options.staged ? "staged revision" : "datasheet page changed";
  const outcomes: RerunOutcome[] = [];
  for (const row of activeKeys(db)) {
    if (options.before && row.created_at > options.before) continue;
    const input = JSON.parse(row.input_json) as StoredInput;
    if (!input.parts.some((part) => samePart(part.mpn, mpn))) continue;
    const workDir = checkWorkDir(`rerun_${row.id}`);
    let verdict: RerunOutcome["verdict"] = "error";
    let summary: string;
    try {
      const result = await run({ ...input, kitRoot: options.kitRoot, workDir, pio: false });
      verdict = result.verdict;
      summary = result.summary;
    } catch (error) {
      summary = `the re-run failed to run: ${error instanceof Error ? error.message : String(error)}`;
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
    const revoked = verdict === "no_contact" && revokeKey(row.id, `${label} for ${mpn}${options.cause ? ` (${options.cause})` : ""}; the stored check was run again: ${summary}`, db);
    outcomes.push({ key_id: row.id, design_hash: row.design_hash, verdict, revoked, summary });
  }
  return outcomes;
}

/**
 * Handle every Monitor event history/monitors.ts has recorded and this module has not yet seen. The watch's kit id
 * is the part. Safe to call often (each event is handled once) and from anywhere: the order route calls it before
 * it validates a key, so a change that arrived through the existing /api/keenable/monitor route counts too.
 */
export async function handleMonitorEvents(options: ExpiryOptions = {}): Promise<{ watch_id: string; run_id: string; part: string; reruns: RerunOutcome[] }[]> {
  const db = orderKeyDb(options.db ?? getDb());
  const hasEvents = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'history_watch_events'").get();
  if (!hasEvents) return [];
  const pending = db
    .prepare(
      `SELECT e.watch_id, e.run_id, e.recorded_at, w.kit_id FROM history_watch_events e JOIN history_watches w ON w.id = e.watch_id
       WHERE NOT EXISTS (SELECT 1 FROM order_key_events h WHERE h.watch_id = e.watch_id AND h.run_id = e.run_id) ORDER BY e.recorded_at`,
    )
    .all() as { watch_id: string; run_id: string; recorded_at: string; kit_id: string }[];
  const handled = [];
  for (const event of pending) {
    // Claim the event first: two requests at once must not both re-run it.
    const claimed = db.prepare("INSERT INTO order_key_events (watch_id, run_id, handled_at, result_json) VALUES (?, ?, ?, '[]') ON CONFLICT DO NOTHING").run(event.watch_id, event.run_id, new Date().toISOString()).changes;
    if (!claimed) continue;
    const reruns = await recheckPart(event.kit_id, { ...options, db, before: event.recorded_at, cause: `Keenable monitor run ${event.run_id}` });
    db.prepare("UPDATE order_key_events SET result_json = ? WHERE watch_id = ? AND run_id = ?").run(JSON.stringify(reruns), event.watch_id, event.run_id);
    handled.push({ watch_id: event.watch_id, run_id: event.run_id, part: event.kit_id, reruns });
  }
  return handled;
}
