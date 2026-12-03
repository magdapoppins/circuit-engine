// Order keys: issued when a FirstAck check ends in `contact`, bound to the design hash, signed by this server.
//
// Why not a CREEM license key: CREEM's API (docs.creem.io/api-reference/openapi.json, read 2026-12-03) has
// POST /v1/licenses/activate, /validate and /deactivate, but no call that issues a key. A key exists only after a
// customer completes a checkout of a product with a `licenseKey` feature, which needs a person in a browser per
// key. So the key is ours: HMAC-SHA256 with ORDERKEY_SECRET over (key id, design hash, customer). No CREEM call is
// made or imitated here; the money (the check's debit) still goes through CREEM in ledger.ts.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { CheckInput } from "../check/check";
import { getDb, type Db } from "../db";
import { changedSince, type Fingerprint } from "./hash";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS order_keys (
  id TEXT PRIMARY KEY NOT NULL,
  customer_id TEXT NOT NULL,
  design_hash TEXT NOT NULL,
  check_id TEXT,
  fingerprint_json TEXT NOT NULL,
  input_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  revoked_reason TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS order_keys_customer ON order_keys(customer_id, created_at);
CREATE TABLE IF NOT EXISTS order_key_events (
  watch_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  handled_at TEXT NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (watch_id, run_id)
);`;

export function orderKeyDb(db: Db = getDb()): Db {
  db.exec(SCHEMA);
  return db;
}

export class OrderKeyConfigError extends Error {}

function secret(): string {
  const value = process.env.ORDERKEY_SECRET ?? "";
  if (value.length < 16) throw new OrderKeyConfigError("ORDERKEY_SECRET is not set on this server (at least 16 characters): order keys cannot be issued or validated.");
  return value;
}

const sign = (id: string, designHash: string, customerId: string) =>
  createHmac("sha256", secret()).update(`firstack-orderkey-v1\n${id}\n${designHash}\n${customerId}`).digest("base64url");

/** What a re-run needs: the check's own input, without a work directory. */
export type StoredInput = Pick<CheckInput, "netlist" | "firmware" | "parts" | "mcu">;

export interface OrderKeyRow {
  id: string;
  customer_id: string;
  design_hash: string;
  check_id: string | null;
  fingerprint_json: string;
  input_json: string;
  status: "active" | "revoked";
  revoked_reason: string | null;
  revoked_at: string | null;
  created_at: string;
}

/** Issue a key for a design that just passed. Call only on verdict `contact`. */
export function issueKey(customerId: string, fp: Fingerprint, input: StoredInput, checkId: string | null, db: Db = getDb()): { key: string; id: string; design_hash: string } {
  const id = `ok_${randomBytes(9).toString("hex")}`;
  const key = `fak_${id}.${sign(id, fp.design_hash, customerId)}`;
  orderKeyDb(db)
    .prepare("INSERT INTO order_keys (id, customer_id, design_hash, check_id, fingerprint_json, input_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(id, customerId, fp.design_hash, checkId, JSON.stringify(fp), JSON.stringify({ netlist: input.netlist, firmware: input.firmware, parts: input.parts, mcu: input.mcu }), new Date().toISOString());
  return { key, id, design_hash: fp.design_hash };
}

export type Validation =
  | { status: "valid"; id: string; design_hash: string; issued_at: string }
  /** Not one of our keys, or not this customer's: the signature does not hold. */
  | { status: "invalid"; why: string }
  | { status: "revoked"; id: string; reason: string; revoked_at: string | null }
  | { status: "design_changed"; id: string; passed_hash: string; design_hash: string; changed: string[] };

const same = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Is this key good for exactly this design, for this customer, now? */
export function validateKey(key: string, customerId: string, now: Fingerprint, db: Db = getDb()): Validation {
  const match = /^fak_(ok_[0-9a-f]{18})\.([A-Za-z0-9_-]{43})$/.exec(key.trim());
  if (!match) return { status: "invalid", why: "not an order key (fak_...)" };
  const [, id, signature] = match;
  const row = orderKeyDb(db).prepare("SELECT * FROM order_keys WHERE id = ?").get(id) as OrderKeyRow | undefined;
  // The signature is checked against the design the key was issued for, so a forged or foreign key never learns more.
  if (!row || row.customer_id !== customerId || !same(signature, sign(row.id, row.design_hash, customerId))) return { status: "invalid", why: "the key's signature does not hold for this customer" };
  if (row.status === "revoked") return { status: "revoked", id, reason: row.revoked_reason ?? "revoked", revoked_at: row.revoked_at };
  if (row.design_hash !== now.design_hash) {
    const changed = changedSince(JSON.parse(row.fingerprint_json) as Fingerprint, now);
    return { status: "design_changed", id, passed_hash: row.design_hash, design_hash: now.design_hash, changed: changed.length ? changed : ["the design"] };
  }
  return { status: "valid", id, design_hash: row.design_hash, issued_at: row.created_at };
}

export function revokeKey(id: string, reason: string, db: Db = getDb()): boolean {
  return orderKeyDb(db).prepare("UPDATE order_keys SET status = 'revoked', revoked_reason = ?, revoked_at = ? WHERE id = ? AND status = 'active'").run(reason.slice(0, 500), new Date().toISOString(), id).changes > 0;
}

export const activeKeys = (db: Db = getDb()) => orderKeyDb(db).prepare("SELECT * FROM order_keys WHERE status = 'active' ORDER BY created_at").all() as OrderKeyRow[];
