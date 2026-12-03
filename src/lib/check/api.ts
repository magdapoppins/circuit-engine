// POST /api/v1/check: request parsing and money. One rule, as on the kit route: you pay only when it passes.
// A check costs CHECK_CREDITS, debited when the run starts and KEPT only on the verdict "contact". "no_contact"
// and "cannot_judge" reverse it with the reason; what can be refused before running (unknown part or MCU, an
// unreadable netlist, an upload over the limits) is never debited at all. Failing runs of one design are free
// FREE_FAILS_PER_DAY times per customer per day; after that the route answers 429 until the design changes. Across
// all designs a customer gets FREE_FAILS_PER_CUSTOMER_PER_DAY free failures a day, so editing one byte cannot reset it.
import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "../db";
import { refund } from "../ledger";
import { analyseBoard, type Mapping } from "./board";
import { LIMITS, overLimit, runCheck, type CheckInput, type CheckResult } from "./check";
import { kitRoot, loadFacts } from "./facts";
import { parseNetlist } from "./netlist";
import type { FwFile } from "./scan";

export const CHECK_CREDITS = 20;
export const FREE_FAILS_PER_DAY = 10;
export const FREE_FAILS_PER_CUSTOMER_PER_DAY = 30;

/** One design = this netlist, these firmware files, this part mapping. Any edit gives a new hash. */
export function designHash(input: Omit<CheckInput, "workDir">): string {
  const hash = createHash("sha256");
  const add = (text: string) => hash.update(`${text.length}:${text}`);
  add(input.netlist);
  for (const file of [...input.firmware].sort((a, b) => (a.path < b.path ? -1 : 1))) { add(file.path); add(file.content); }
  add(JSON.stringify([...input.parts].map((p) => [p.ref, p.mpn]).sort()));
  add(input.mcu ?? "");
  return hash.digest("hex");
}

/** Runs of this design by this customer in the last 24 hours that ended without a kept debit. */
export function freeFailsToday(customerId: string, design: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM items WHERE customer_id = ? AND kind = 'check' AND json_extract(input_json, '$.design') = ? AND json_extract(verdict_json, '$.charged') = 0 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')")
    .get(customerId, design) as { n: number };
  return row.n;
}
/** Runs by this customer in the last 24 hours, any design, that ended without a kept debit. */
export function freeFailsTodayAll(customerId: string): number {
  const row = getDb()
    .prepare("SELECT COUNT(*) AS n FROM items WHERE customer_id = ? AND kind = 'check' AND json_extract(verdict_json, '$.charged') = 0 AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')")
    .get(customerId) as { n: number };
  return row.n;
}

/** Why a new free failure would be refused (the 429 message), or null when it may run. `change` says what to edit. */
export function freeFailCap(customerId: string, design: string, change: string): string | null {
  if (freeFailsToday(customerId, design) >= FREE_FAILS_PER_DAY) {
    return `This design has failed ${FREE_FAILS_PER_DAY} free checks in the last 24 hours. ${change} and check again.`;
  }
  if (freeFailsTodayAll(customerId) >= FREE_FAILS_PER_CUSTOMER_PER_DAY) {
    return `Your checks have failed ${FREE_FAILS_PER_CUSTOMER_PER_DAY} times for free in the last 24 hours, across all designs. Try again later.`;
  }
  return null;
}
export const newCheckId = () => `chk_${randomBytes(8).toString("hex")}`;

export type Parsed = { ok: true; input: Omit<CheckInput, "workDir"> } | { ok: false; message: string };

const REF = /^[A-Za-z#][A-Za-z0-9_#-]{0,15}$/;

/** {netlist, firmware_files: [{path, content}], parts: {U3: "TMP117"}, mcu_ref?}; `firmware` and parts as [{ref, mpn}] are accepted too. */
export function parseRequest(body: Record<string, unknown>): Parsed {
  const bad = (message: string): Parsed => ({ ok: false, message });
  if (typeof body.netlist !== "string" || !body.netlist.trim()) return bad("netlist is required: the text of a KiCad netlist (kicad-cli sch export netlist).");
  const rawFiles = body.firmware_files ?? body.firmware;
  if (!Array.isArray(rawFiles) || !rawFiles.length) return bad("firmware_files is required: [{path, content}] with the sketch or PlatformIO sources.");
  if (rawFiles.length > LIMITS.firmware_files) return bad(`firmware_files holds at most ${LIMITS.firmware_files} files.`);
  const firmware: FwFile[] = [];
  for (const raw of rawFiles as unknown[]) {
    const file = raw as { path?: unknown; content?: unknown } | null;
    if (!file || typeof file.path !== "string" || typeof file.content !== "string") return bad("every firmware file needs a path and a content string.");
    const path = file.path.replace(/\\/g, "/").replace(/^\.\//, "");
    if (path.length > 200 || path.startsWith("/") || path.split("/").some((part) => !part || part === ".." || part.startsWith(".")) || !/^[A-Za-z0-9_.+\-/]+$/.test(path)) return bad(`firmware file path not accepted: ${file.path.slice(0, 80)}`);
    firmware.push({ path, content: file.content });
  }
  const rawParts = body.parts;
  if (!rawParts || typeof rawParts !== "object") return bad('parts is required: {"U3": "TMP117"} (reference to part number).');
  // Also accepted: [{ref, mpn}].
  const entries: [string, unknown][] = Array.isArray(rawParts)
    ? (rawParts as unknown[]).map((item) => { const p = (item ?? {}) as { ref?: unknown; mpn?: unknown }; return [typeof p.ref === "string" ? p.ref : "", p.mpn]; })
    : Object.entries(rawParts as Record<string, unknown>);
  const parts: Mapping[] = [];
  for (const [ref, mpn] of entries) {
    if (!REF.test(ref) || typeof mpn !== "string" || !mpn.trim() || mpn.length > 60) return bad(`parts entry not accepted: ${ref.slice(0, 20)}`);
    parts.push({ ref, mpn: mpn.trim() });
  }
  if (!parts.length) return bad("parts needs at least one reference.");
  const mcu = body.mcu_ref ?? body.mcu;
  if (mcu !== undefined && mcu !== null && (typeof mcu !== "string" || !REF.test(mcu))) return bad("mcu_ref must be a reference such as U2.");
  const input = { netlist: body.netlist, firmware, parts, mcu: typeof mcu === "string" ? mcu : undefined };
  const limit = overLimit(input);
  return limit ? bad(`${limit}.`) : { ok: true, input };
}

/** What can be decided without running anything: null when the run is worth starting (and charging). */
export function refuseBeforeRun(input: Omit<CheckInput, "workDir">): string[] | null {
  try {
    const view = analyseBoard(parseNetlist(input.netlist), input.parts, input.mcu, (mpn) => loadFacts(mpn, input.kitRoot));
    return view.cannot_judge.length ? view.cannot_judge : null;
  } catch (error) {
    return [`the netlist could not be read (${error instanceof Error ? error.message : String(error)})`];
  }
}

export const checkWorkDir = (id: string) => resolve(kitRoot(), "..", "check", "_work", id);

export interface CheckLedger {
  credits: number;
  debit_tx: string | null;
  reverse_tx: string | null;
  reversed: boolean;
  reason: string | null;
}

/** Run a debited check and settle it: keep the debit on contact, reverse it on no_contact, cannot_judge or a crash. */
export async function runCharged(id: string, input: Omit<CheckInput, "workDir">, debitTx: string, run: typeof runCheck = runCheck): Promise<{ result: CheckResult | null; error: string | null; ledger: CheckLedger }> {
  const workDir = checkWorkDir(id);
  let result: CheckResult | null = null;
  let error: string | null = null;
  try {
    // The server builds for the ESP32 only when asked to (CHECK_PIO=1): a first build takes minutes.
    result = await run({ ...input, workDir, pio: process.env.CHECK_PIO === "1" });
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  const passed = result !== null && result.verdict === "contact";
  const judged = result !== null && result.verdict !== "cannot_judge";
  const reason = passed
    ? null
    : (result
        ? result.verdict === "no_contact"
          ? `no contact: ${result.summary.replace(/^No contact:\s*/i, "")}`
          : `cannot judge: ${result.cannot_judge[0] ?? result.summary}`
        : `the check failed to run: ${error}`
      ).slice(0, 300);
  let reverseTx: string | null = null;
  if (!passed) {
    const refunded = await refund(id, reason ?? undefined);
    reverseTx = refunded.ok ? refunded.txId : null;
  }
  getDb()
    .prepare("UPDATE items SET status = ?, verdict_json = ? WHERE id = ?")
    .run(judged ? "done" : "failed", JSON.stringify({ status: passed ? "ok" : judged ? "failed" : "unknown", reasons: [result?.summary ?? error ?? "not judged"], charged: passed }), id);
  return { result, error, ledger: { credits: CHECK_CREDITS, debit_tx: debitTx, reverse_tx: reverseTx, reversed: !passed, reason } };
}
