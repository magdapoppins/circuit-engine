// The credit ledger: CREEM holds the balance, our `ledger` table says what each movement paid for.
// Rule "pay only if proven": charge() debits an item's price, refund() reverses exactly that debit.
import { randomBytes } from "node:crypto";
import { noteApiMovement } from "./api-events";
import * as creem from "./creem";
import { getDb, type Db } from "./db";
import { ApiError } from "./http";
import type { ItemKind, ItemStatus, LedgerEntry as BaseLedgerEntry } from "./types";

/** Name of the CREEM credit account; the pack products fund the account with this name. */
export const BUCKET = "credits";
export const KIT_RUN_CREDITS = 100;

export const PACKS = {
  "200": { credits: 200, price_cents: 1900, external_id: "parts_desk_pack_200" },
  "600": { credits: 600, price_cents: 4900, external_id: "parts_desk_pack_600" },
} as const;
export type Pack = keyof typeof PACKS;
export const DEFAULT_PACK: Pack = "200";
export const isPack = (value: unknown): value is Pack => typeof value === "string" && Object.hasOwn(PACKS, value);

/** Smallest pack that covers the wanted credits (the largest when none does). */
export function packFor(credits: number): Pack {
  return (Object.keys(PACKS) as Pack[]).find((pack) => PACKS[pack].credits >= credits) ?? "600";
}

export interface Customer {
  id: string;
  api_key: string;
  email: string;
  creem_customer_id: string;
  creem_account_id: string;
}

export interface NewItem {
  kind: ItemKind;
  input: Record<string, unknown>;
  status?: ItemStatus;
}

export type ChargeResult =
  | { ok: true; txId: string }
  | { ok: false; reason: "insufficient_balance"; checkout_url: string };

export type RefundResult = { ok: true; txId: string } | { ok: false; reason: "not_charged" };

export const newId = (prefix: string) => `${prefix}_${randomBytes(12).toString("hex")}`;

const normalEmail = (email: string) => email.trim().toLowerCase();

export function findCustomerByEmail(email: string): Customer | null {
  return (getDb().prepare("SELECT * FROM customers WHERE email = ?").get(normalEmail(email)) as Customer | undefined) ?? null;
}

export function findCustomerByApiKey(apiKey: string): Customer | null {
  return (getDb().prepare("SELECT * FROM customers WHERE api_key = ?").get(apiKey) as Customer | undefined) ?? null;
}

export function getCustomer(customerId: string): Customer {
  const customer = getDb().prepare("SELECT * FROM customers WHERE id = ?").get(customerId) as Customer | undefined;
  if (!customer) throw new Error(`unknown customer ${customerId}`);
  return customer;
}

async function ensureAccount(creemCustomerId: string): Promise<string> {
  try {
    return (await creem.createAccount({ customer_id: creemCustomerId, name: BUCKET, unit_label: BUCKET })).id;
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 409) throw error;
    const { data } = await creem.listAccounts(creemCustomerId);
    const account = data.find((candidate) => candidate.name.toLowerCase() === BUCKET);
    if (!account) throw error;
    return account.id;
  }
}

/** Our customer for this email, with a CREEM customer and its credit account; created on first use. */
export async function ensureCustomer(email: string): Promise<Customer> {
  const address = normalEmail(email);
  const known = findCustomerByEmail(address);
  if (known) return known;
  const creemCustomer = (await creem.findCustomerByEmail(address)) ?? (await creem.createCustomer({ email: address }));
  const accountId = await ensureAccount(creemCustomer.id);
  getDb()
    .prepare("INSERT OR IGNORE INTO customers (id, api_key, email, creem_customer_id, creem_account_id) VALUES (?, ?, ?, ?, ?)")
    .run(newId("cus"), `pd_${randomBytes(24).toString("hex")}`, address, creemCustomer.id, accountId);
  return findCustomerByEmail(address)!;
}

export function balance(customerId: string): Promise<number> {
  return creem.getBalance(getCustomer(customerId).creem_account_id);
}

// Survives Next.js dev reloads; one upsert per pack per process.
const cache = globalThis as unknown as { partsDeskPacks?: Partial<Record<Pack, Promise<string>>> };

/** CREEM product id of a pack. The upsert by external_id makes this safe to call from anywhere. */
export function packProductId(pack: Pack): Promise<string> {
  const products = (cache.partsDeskPacks ??= {});
  const { credits, price_cents, external_id } = PACKS[pack];
  products[pack] ??= creem
    .createProduct({
      name: `CIRCUIT ENGINE ${credits} credits`,
      description: `${credits} credits for CIRCUIT ENGINE. You pay only when a run passes.`,
      price: price_cents,
      currency: "EUR",
      billing_type: "onetime",
      external_id,
      features: [
        {
          type: "customerCredits",
          description: `${credits} credits`,
          customer_credits: { amount: String(credits), unit_label: BUCKET, bucket_name: BUCKET },
        },
      ],
    })
    .then((product) => product.id)
    .catch((error: unknown) => {
      delete products[pack];
      throw error;
    });
  return products[pack];
}

export async function topupCheckout(
  customerId: string,
  pack: Pack = DEFAULT_PACK,
  successUrl?: string,
): Promise<{ checkout_id: string; checkout_url: string }> {
  const customer = getCustomer(customerId);
  const checkout = await creem.createCheckout({
    product_id: await packProductId(pack),
    request_id: newId("top"),
    success_url: successUrl || process.env.TOPUP_SUCCESS_URL || undefined,
    customer: { id: customer.creem_customer_id },
    metadata: { customer_id: customer.id, pack },
  });
  if (!checkout.checkout_url) throw new Error(`CREEM checkout ${checkout.id} has no checkout_url`);
  return { checkout_id: checkout.id, checkout_url: checkout.checkout_url };
}

/**
 * The checkout a 402 points at. An agent that keeps hitting 402 while its owner pays gets the same link instead of
 * a new CREEM checkout per call: one unpaid checkout per customer and pack is reused for CHECKOUT_REUSE_MS
 * (default 10 minutes). A checkout counts as paid once its topup row exists. POST /api/v1/topup is an explicit
 * request and still calls topupCheckout directly.
 */
async function paymentCheckout(customerId: string, pack: Pack = DEFAULT_PACK): Promise<string> {
  const db = ledgerDb();
  const reuseMs = Number(process.env.CHECKOUT_REUSE_MS ?? 600_000);
  const open = db
    .prepare("SELECT checkout_id, checkout_url, created_ms FROM ledger_open_checkout WHERE customer_id = ? AND pack = ?")
    .get(customerId, pack) as { checkout_id: string; checkout_url: string; created_ms: number } | undefined;
  const paid = open && db.prepare("SELECT 1 FROM ledger WHERE id = ?").get(`led_top_${open.checkout_id}`);
  if (open && !paid && Date.now() - open.created_ms < reuseMs) return open.checkout_url;
  const fresh = await topupCheckout(customerId, pack);
  db.prepare(`
    INSERT INTO ledger_open_checkout (customer_id, pack, checkout_id, checkout_url, created_ms) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (customer_id, pack) DO UPDATE SET
      checkout_id = excluded.checkout_id, checkout_url = excluded.checkout_url, created_ms = excluded.created_ms
  `).run(customerId, pack, fresh.checkout_id, fresh.checkout_url, Date.now());
  return fresh.checkout_url;
}

export interface LedgerEntry extends BaseLedgerEntry {
  reason: "kit_run" | "kit_run_not_proven" | "topup" | "grant" | "subscription";
  creem_event_id: string | null;
  creem_checkout_id: string | null;
  creem_event_type: string | null;
  reversal_of: string | null;
  cause: string | null;
  amount_eur: number;
}

const DEFAULT_REVERSAL_CAUSE = "Kit run was not proven.";
const initialized = new WeakSet<Db>();

function ledgerDb(): Db {
  const db = getDb();
  if (!initialized.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS ledger_metadata (
        ledger_id TEXT PRIMARY KEY REFERENCES ledger(id) ON DELETE CASCADE,
        pack TEXT NOT NULL,
        amount_eur REAL NOT NULL,
        cause TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger_creem_reference (
        ledger_id TEXT PRIMARY KEY REFERENCES ledger(id) ON DELETE CASCADE,
        event_id TEXT NOT NULL,
        event_type TEXT NOT NULL,
        checkout_id TEXT
      );
      CREATE TABLE IF NOT EXISTS ledger_pending_debit (
        item_id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS ledger_pending_refund (
        item_id TEXT PRIMARY KEY,
        cause TEXT,
        attempts INTEGER NOT NULL DEFAULT 1,
        last_error TEXT,
        updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );
      CREATE TABLE IF NOT EXISTS ledger_open_checkout (
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        pack TEXT NOT NULL,
        checkout_id TEXT NOT NULL,
        checkout_url TEXT NOT NULL,
        created_ms INTEGER NOT NULL,
        PRIMARY KEY (customer_id, pack)
      );
    `);
    initialized.add(db);
  }
  return db;
}

const packBySize = (credits: number) => (Object.keys(PACKS) as Pack[]).find((pack) => PACKS[pack].credits === credits);

function amountEur(credits: number, pack: Pack): number {
  const { credits: packCredits, price_cents } = PACKS[pack];
  // Convert at the pack's credits-per-EUR rate, rounding in cents using the integer pack price.
  return Math.round((credits * price_cents) / packCredits) / 100;
}

function latestPack(db: Db, customerId: string): Pack {
  const row = db.prepare(`
    SELECT l.amount, m.pack FROM ledger l LEFT JOIN ledger_metadata m ON m.ledger_id = l.id
    WHERE l.customer_id = ? AND l.kind = 'topup'
      AND l.id NOT GLOB 'led_grant_*' AND l.id NOT GLOB 'led_sub_*'
    ORDER BY l.created_at DESC, l.rowid DESC LIMIT 1
  `).get(customerId) as { amount: number; pack: Pack | null } | undefined;
  return row ? row.pack ?? packBySize(row.amount) ?? DEFAULT_PACK : DEFAULT_PACK;
}

interface LedgerRow {
  id: string;
  customer_id: string;
  amount: number;
  creem_tx_id: string | null;
  pack: Pack | null;
  amount_eur: number | null;
}

function ledgerRow(db: Db, itemId: string, kind: "debit" | "reverse"): LedgerRow | undefined {
  return db.prepare(`
    SELECT l.id, l.customer_id, l.amount, l.creem_tx_id, m.pack, m.amount_eur
    FROM ledger l LEFT JOIN ledger_metadata m ON m.ledger_id = l.id
    WHERE l.item_id = ? AND l.kind = ?
  `).get(itemId, kind) as LedgerRow | undefined;
}

interface CreemReference {
  eventId: string;
  eventType: string;
  checkoutId?: string;
}

// Call inside a transaction. The first local booking wins, including its rate and cause.
function recordMovement(db: Db, movement: {
  id: string; customerId: string; itemId?: string; kind: BaseLedgerEntry["kind"]; amount: number;
  txId: string | null; pack: Pack; amountEur?: number; cause?: string; reference?: CreemReference;
}): boolean {
  const { id, customerId, itemId, kind, amount, txId, pack, cause } = movement;
  const inserted = db.prepare(`
    INSERT INTO ledger (id, customer_id, item_id, kind, amount, creem_tx_id) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT DO NOTHING
  `).run(id, customerId, itemId ?? null, kind, amount, txId);
  if (!inserted.changes) return false;
  db.prepare("INSERT INTO ledger_metadata (ledger_id, pack, amount_eur, cause) VALUES (?, ?, ?, ?)")
    .run(id, pack, movement.amountEur ?? amountEur(amount, pack), cause ?? null);
  if (movement.reference) {
    const { eventId, eventType, checkoutId } = movement.reference;
    db.prepare("INSERT INTO ledger_creem_reference VALUES (?, ?, ?, ?)").run(id, eventId, eventType, checkoutId ?? null);
  }
  return true;
}

/** Subscription receipts share the ledger; non-payment events have a zero credit movement. */
export function recordSubscriptionEvent(input: {
  customerId: string; receiptId: string; eventId: string; eventType: string; checkoutId?: string;
  credits: number; txId: string | null; euros: number;
}): boolean {
  return recordMovement(ledgerDb(), {
    id: `led_sub_${input.receiptId}`, customerId: input.customerId, kind: "topup", amount: input.credits,
    txId: input.txId, pack: DEFAULT_PACK, amountEur: input.euros, reference: input,
  });
}

function transactionAmount(tx: creem.CreditTransaction, accountId: string, side: "debit" | "credit", fallback: number): number {
  const amount = Number(tx.entries?.find((entry) => entry.account_id === accountId && entry.side === side)?.amount);
  return Number.isSafeInteger(amount) && amount > 0 ? amount : fallback;
}

/**
 * Debit an item's price. Safe to repeat: the same item is debited once (our row, and CREEM's idempotency key).
 * Pass `item` to have the item row created with the debit, so a refused charge leaves nothing behind.
 */
export async function charge(customerId: string, itemId: string, credits: number, item?: NewItem): Promise<ChargeResult> {
  const db = ledgerDb();
  // Settle reversals that failed earlier first, so a customer's balance is right before the next debit.
  if (db.prepare("SELECT 1 FROM ledger_pending_refund LIMIT 1").get()) await settlePendingRefunds();
  const customer = getCustomer(customerId);
  const claim = db.transaction(() => {
    const existing = db.prepare("SELECT customer_id FROM items WHERE id = ?").get(itemId) as { customer_id: string } | undefined;
    const pending = db.prepare("SELECT customer_id FROM ledger_pending_debit WHERE item_id = ?").get(itemId) as { customer_id: string } | undefined;
    const debit = ledgerRow(db, itemId, "debit");
    if ([existing, pending, debit].some((row) => row && row.customer_id !== customerId)) {
      throw new Error("item belongs to another customer");
    }
    if (!existing && !item) throw new Error(`unknown item ${itemId}`);
    // Reserve ownership before the remote call, even across processes. On failure keep the claim:
    // a timeout may have moved credits, and the same item must always retry on the same account.
    if (!existing && !pending) {
      db.prepare("INSERT INTO ledger_pending_debit (item_id, customer_id) VALUES (?, ?)").run(itemId, customerId);
    }
    return { txId: debit?.creem_tx_id, pack: latestPack(db, customerId) };
  }).immediate();
  if (claim.txId) return { ok: true, txId: claim.txId };

  let tx: creem.CreditTransaction;
  try {
    tx = await creem.debit(customer.creem_account_id, { amount: credits, reference: itemId, idempotency_key: `debit:${itemId}` });
  } catch (error) {
    if (!creem.isInsufficientBalance(error)) throw error;
    // CREEM refused the debit, so no credits moved: the claim has nothing left to protect.
    db.prepare("DELETE FROM ledger_pending_debit WHERE item_id = ? AND customer_id = ?").run(itemId, customerId);
    return { ok: false, reason: "insufficient_balance", checkout_url: await paymentCheckout(customerId) };
  }
  const { txId, amount, inserted } = db.transaction(() => {
    if (item) {
      db.prepare("INSERT OR IGNORE INTO items (id, customer_id, kind, input_json, status) VALUES (?, ?, ?, ?, ?)").run(
        itemId,
        customerId,
        item.kind,
        JSON.stringify(item.input),
        item.status ?? "pending",
      );
    }
    const amount = transactionAmount(tx, customer.creem_account_id, "debit", credits);
    const inserted = recordMovement(db, {
      id: newId("led"), customerId, itemId, kind: "debit", txId: tx.id, pack: claim.pack,
      amount,
    });
    if (inserted) db.prepare("UPDATE items SET charged = 1 WHERE id = ?").run(itemId);
    db.prepare("DELETE FROM ledger_pending_debit WHERE item_id = ?").run(itemId);
    return { txId: inserted ? tx.id : ledgerRow(db, itemId, "debit")?.creem_tx_id ?? tx.id, amount, inserted };
  })();
  if (inserted) noteApiMovement(customerId, itemId, "debit", amount);
  return { ok: true, txId };
}

/**
 * Reverse an item's debit. Safe to repeat: the second call returns the first reversal. When CREEM's reverse call
 * fails, the item is queued in ledger_pending_refund before the error is rethrown, so an unproven run never stays
 * charged just because one call failed: settlePendingRefunds() retries the queue before every new debit.
 */
export async function refund(itemId: string, cause?: string): Promise<RefundResult> {
  const db = ledgerDb();
  const debit = ledgerRow(db, itemId, "debit");
  if (!debit?.creem_tx_id) return { ok: false, reason: "not_charged" };
  const done = ledgerRow(db, itemId, "reverse");
  if (done?.creem_tx_id) return { ok: true, txId: done.creem_tx_id };

  const customer = getCustomer(debit.customer_id);
  let id: string;
  try {
    ({ id } = await creem.reverse(customer.creem_account_id, { transaction_id: debit.creem_tx_id }));
  } catch (error) {
    db.prepare(`
      INSERT INTO ledger_pending_refund (item_id, cause, last_error) VALUES (?, ?, ?)
      ON CONFLICT (item_id) DO UPDATE SET attempts = attempts + 1, last_error = excluded.last_error,
        cause = COALESCE(ledger_pending_refund.cause, excluded.cause), updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
    `).run(itemId, cause?.trim() || null, error instanceof Error ? error.message.slice(0, 300) : String(error));
    throw error;
  }
  db.prepare("DELETE FROM ledger_pending_refund WHERE item_id = ?").run(itemId);
  const { txId, inserted } = db.transaction(() => {
    const inserted = recordMovement(db, {
      id: newId("led"), customerId: debit.customer_id, itemId, kind: "reverse", txId: id,
      amount: debit.amount, pack: debit.pack ?? DEFAULT_PACK, amountEur: debit.amount_eur ?? undefined,
      cause: cause?.trim() || DEFAULT_REVERSAL_CAUSE,
    });
    if (inserted) db.prepare("UPDATE items SET charged = 0 WHERE id = ?").run(itemId);
    return { txId: inserted ? id : ledgerRow(db, itemId, "reverse")?.creem_tx_id ?? id, inserted };
  })();
  if (inserted) noteApiMovement(debit.customer_id, itemId, "reverse", debit.amount);
  return { ok: true, txId };
}

/** Retry reversals that failed earlier. Each is safe to repeat; one that fails again stays queued. Returns how many settled. */
export async function settlePendingRefunds(): Promise<number> {
  const db = ledgerDb();
  const pending = db.prepare("SELECT item_id, cause FROM ledger_pending_refund ORDER BY updated_at LIMIT 20").all() as { item_id: string; cause: string | null }[];
  let settled = 0;
  for (const row of pending) {
    try {
      const result = await refund(row.item_id, row.cause ?? undefined);
      if (!result.ok) db.prepare("DELETE FROM ledger_pending_refund WHERE item_id = ?").run(row.item_id);
      settled += 1;
    } catch (error) {
      console.error(`pending refund of ${row.item_id} failed again:`, error);
    }
  }
  return settled;
}

/** Stand-in funding for automated tests only. Human funding goes through CREEM checkout. */
export async function grant(customerId: string, credits: number, ref: string): Promise<string> {
  if (process.env.NODE_ENV !== "test" && !creem.isLocalTestFixture()) throw new Error("Stand-in credit grants are test-only.");
  const db = ledgerDb();
  const customer = getCustomer(customerId);
  const pack = latestPack(db, customerId);
  const tx = await creem.credit(customer.creem_account_id, { amount: credits, reference: ref, idempotency_key: `grant:${ref}` });
  db.transaction(() => recordMovement(db, {
    id: `led_grant_${tx.id}`, customerId, kind: "topup", txId: tx.id, pack,
    amount: transactionAmount(tx, customer.creem_account_id, "credit", credits),
  }))();
  return tx.id;
}

/** Newest first, each entry with the item it paid for. */
export function entries(customerId: string, limit = 200): LedgerEntry[] {
  const rows = ledgerDb()
    .prepare(
      `SELECT l.id, l.item_id, l.kind, l.amount, l.creem_tx_id, l.created_at,
              i.kind AS item_kind, i.status AS item_status, i.input_json,
              m.amount_eur, m.cause, debit.id AS reversal_of,
              ref.event_id AS creem_event_id, ref.event_type AS creem_event_type,
              COALESCE(ref.checkout_id, CASE WHEN l.id GLOB 'led_top_*' THEN substr(l.id, 9) END) AS creem_checkout_id,
              debit.amount AS debit_amount, dm.amount_eur AS debit_amount_eur
       FROM ledger l LEFT JOIN items i ON i.id = l.item_id
       LEFT JOIN ledger_metadata m ON m.ledger_id = l.id
       LEFT JOIN ledger_creem_reference ref ON ref.ledger_id = l.id
       LEFT JOIN ledger debit ON l.kind = 'reverse' AND debit.item_id = l.item_id
         AND debit.kind = 'debit' AND debit.customer_id = l.customer_id
       LEFT JOIN ledger_metadata dm ON dm.ledger_id = debit.id
       WHERE l.customer_id = ? ORDER BY l.created_at DESC, l.rowid DESC LIMIT ?`,
    )
    .all(customerId, limit) as (Omit<LedgerEntry, "item" | "reason" | "amount_eur"> & {
    amount_eur: number | null;
    debit_amount: number | null;
    debit_amount_eur: number | null;
    item_kind: ItemKind | null;
    item_status: ItemStatus | null;
    input_json: string | null;
  })[];
  return rows.map(({ item_kind, item_status, input_json, debit_amount, debit_amount_eur, amount_eur, cause, ...entry }) => {
    const reason = entry.kind === "debit" ? "kit_run" : entry.kind === "reverse" ? "kit_run_not_proven"
      : entry.id.startsWith("led_grant_") ? "grant" : entry.id.startsWith("led_sub_") ? "subscription" : "topup";
    const historicalPack = reason === "topup" ? packBySize(entry.amount) ?? DEFAULT_PACK : DEFAULT_PACK;
    return {
      ...entry,
      reason,
      cause: reason === "kit_run_not_proven" ? cause ?? DEFAULT_REVERSAL_CAUSE : null,
      amount_eur: amount_eur ?? debit_amount_eur ?? amountEur(debit_amount ?? entry.amount, historicalPack),
      item: item_kind && item_status ? { kind: item_kind, status: item_status, input: JSON.parse(input_json ?? "{}") } : null,
    };
  });
}

/** What the balance should be according to our own rows. */
export function bookedBalance(customerId: string): number {
  const row = getDb()
    .prepare("SELECT COALESCE(SUM(CASE kind WHEN 'debit' THEN -amount ELSE amount END), 0) AS total FROM ledger WHERE customer_id = ?")
    .get(customerId) as { total: number };
  return row.total;
}

/** The part of a checkout.completed event we read. */
export interface CompletedCheckout {
  id?: string;
  request_id?: string;
  metadata?: { customer_id?: string; pack?: string } | null;
  order?: { id?: string; type?: string; status?: string; customer?: string | { id?: string } } | null;
  customer?: string | { id?: string } | null;
  product?: { id?: string; price?: number; billing_type?: string } | null;
  subscription?: string | { id?: string } | null;
}

export type Settlement = "credited" | "granted_by_creem" | "already_settled" | "unknown_customer" | "unknown_pack" | "subscription_checkout" | "unpaid_checkout";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Record a paid checkout's credits, once. The pack products carry a customerCredits feature, so CREEM grants
 * the credits itself and we only write the topup row. Crediting on top of that grant would count the pack twice
 * whenever CREEM's grant lands after we look, so we never do it by default.
 *
 * CREEM_SELF_CREDIT=1 restores the old fallback for a pack sold without the feature: compare the CREEM balance
 * with our booked balance after CREEM_GRANT_WAIT_MS and credit with idempotency key = order id when the pack is
 * missing. That guess can still double-credit a late grant, so keep it off while the packs grant credits.
 */
export async function settleCheckout(
  checkout: CompletedCheckout,
  graceMs = Number(process.env.CREEM_GRANT_WAIT_MS ?? 3000),
  selfCredit = process.env.CREEM_SELF_CREDIT === "1",
  eventId?: string,
): Promise<Settlement> {
  // Maker and Pro are credited only by subscription.paid, even at the same price as a pack.
  if (checkout.subscription || checkout.order?.type === "recurring" || checkout.product?.billing_type === "recurring") return "subscription_checkout";
  if (checkout.order?.status && checkout.order.status !== "paid") return "unpaid_checkout";
  const db = ledgerDb();
  const idOf = (value: string | { id?: string } | null | undefined) => (typeof value === "string" ? value : value?.id);
  const creemCustomerId = idOf(checkout.customer) ?? idOf(checkout.order?.customer);
  const customer =
    (checkout.metadata?.customer_id
      ? (db.prepare("SELECT * FROM customers WHERE id = ?").get(checkout.metadata.customer_id) as Customer | undefined)
      : undefined) ??
    (creemCustomerId
      ? (db.prepare("SELECT * FROM customers WHERE creem_customer_id = ?").get(creemCustomerId) as Customer | undefined)
      : undefined);
  if (!customer || (creemCustomerId && customer.creem_customer_id !== creemCustomerId)) return "unknown_customer";

  const pack = isPack(checkout.metadata?.pack)
    ? checkout.metadata.pack
    : (Object.keys(PACKS) as Pack[]).find((candidate) => PACKS[candidate].price_cents === checkout.product?.price);
  if (!pack) return "unknown_pack";
  const credits = PACKS[pack].credits;

  const checkoutId = checkout.id ?? checkout.order?.id;
  const orderId = checkout.order?.id ?? checkout.id;
  if (!checkoutId || !orderId) return "unknown_pack";
  const rowId = `led_top_${checkoutId}`;
  const reference = eventId ? { eventId, eventType: "checkout.completed", checkoutId } : undefined;
  if (db.prepare("SELECT 1 FROM ledger WHERE id = ?").get(rowId)) return "already_settled";

  const record = (txId: string | null) => db.transaction(() => recordMovement(db, {
    id: rowId, customerId: customer.id, kind: "topup", amount: credits, txId, pack, reference,
  }))();
  if (!selfCredit) return record(null) ? "granted_by_creem" : "already_settled";

  const target = bookedBalance(customer.id) + credits;
  const granted = async () => (await creem.getBalance(customer.creem_account_id)) >= target;
  let byCreem = await granted();
  if (!byCreem && graceMs > 0) {
    // CREEM's own grant may land a moment after the event.
    await sleep(graceMs);
    byCreem = await granted();
  }
  const txId = byCreem
    ? null
    : (await creem.credit(customer.creem_account_id, { amount: credits, reference: `topup:${checkoutId}`, idempotency_key: orderId })).id;
  if (!record(txId)) return "already_settled";
  return byCreem ? "granted_by_creem" : "credited";
}

export type Charged<T> = { paid: true; charged: boolean; result: T } | { paid: false; response: Response };

/**
 * Debit first, run the work, reverse when the work is not proven or throws.
 * Not enough credits: `paid` is false and `response` is the HTTP 402 to return; nothing was created.
 */
export async function withCharge<T extends { proven: boolean; cause?: string }>(
  customer: Pick<Customer, "id">,
  itemId: string,
  credits: number,
  work: () => Promise<T> | T,
  item?: NewItem,
): Promise<Charged<T>> {
  const charged = await charge(customer.id, itemId, credits, item);
  if (!charged.ok) {
    const current = await balance(customer.id);
    return { paid: false, response: paymentRequired(credits, current, charged.checkout_url) };
  }
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await refund(itemId).catch((refundError: unknown) => console.error(`refund of ${itemId} failed:`, refundError));
    throw error;
  }
  if (!result.proven) await refund(itemId, result.cause);
  return { paid: true, charged: result.proven, result };
}

export function paymentRequired(required: number, current: number, checkoutUrl: string): Response {
  return Response.json(
    {
      error: "payment_required",
      credits_needed: required,
      balance: current,
      checkout_url: checkoutUrl,
      retry_after_payment: true,
      // Preserve the fields older HTTP and MCP clients use.
      price: required,
      required,
      shortfall: Math.max(0, required - current),
      topup: { checkout_url: checkoutUrl },
    },
    { status: 402 },
  );
}
