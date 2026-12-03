import * as creem from "./creem";
import { monthlyCredits, PLANS, type Plan } from "./creem-plans";
import { getDb, type Db } from "./db";
import { newId, recordSubscriptionEvent, type CompletedCheckout, type Customer } from "./ledger";

const plans = Object.keys(PLANS) as Plan[];
const cache = globalThis as typeof globalThis & { firstAckPlanIds?: Partial<Record<Plan, Promise<string>>> };

export function planProductId(plan: Plan): Promise<string> {
  const products = (cache.firstAckPlanIds ??= {});
  const { name, price_cents, checks, kits, external_id } = PLANS[plan];
  return products[plan] ??= creem.createProduct({
    name: `CIRCUIT ENGINE ${name}`,
    description: `Monthly credits for ${checks} checks and ${kits} kits. One shared credit balance; pay only when it passes.`,
    price: price_cents, currency: "EUR", billing_type: "recurring", billing_period: "every-month", external_id,
    // No customerCredits feature: our paid-event handler grants explicitly once per invoice.
  }).then(({ id }) => id).catch((error: unknown) => {
    delete products[plan];
    throw error;
  });
}

export async function planCheckout(customer: Customer, plan: Plan) {
  const checkout = await creem.createCheckout({
    product_id: await planProductId(plan), request_id: newId("sub_checkout"),
    customer: { id: customer.creem_customer_id },
    success_url: process.env.CREEM_PLAN_SUCCESS_URL || undefined,
    metadata: { customer_id: customer.id, plan },
  });
  if (!checkout.checkout_url) throw new Error("CREEM did not return a checkout link.");
  return { checkout_id: checkout.id, checkout_url: checkout.checkout_url };
}

export const SUBSCRIPTION_EVENTS = [
  "subscription.active", "subscription.paid", "subscription.scheduled_cancel", "subscription.canceled", "subscription.expired",
] as const;
export type SubscriptionEvent = (typeof SUBSCRIPTION_EVENTS)[number];
export const isSubscriptionEvent = (type: string): type is SubscriptionEvent => SUBSCRIPTION_EVENTS.some((event) => event === type);

type Id = string | { id?: string } | null;
const idOf = (value?: Id) => typeof value === "string" ? value : value?.id;

interface SubscriptionObject {
  id?: string;
  product?: Id;
  customer?: Id;
  metadata?: { customer_id?: string } | null;
  updated_at?: string;
  current_period_end_date?: string | null;
  last_transaction_id?: string | null;
  last_transaction?: { id?: string; status?: string; sub_total?: number; amount?: number } | null;
}

export interface SubscriptionState {
  id: string;
  plan: Plan;
  status: "active" | "scheduled_cancel" | "canceled" | "expired";
  creem_event_id: string;
  current_period_end: string | null;
}

const initialized = new WeakSet<Db>();
function subscriptionDb() {
  const db = getDb();
  if (!initialized.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS creem_subscriptions (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL REFERENCES customers(id) ON DELETE CASCADE,
        plan TEXT NOT NULL,
        status TEXT NOT NULL,
        current_period_end TEXT,
        creem_event_id TEXT NOT NULL,
        event_at INTEGER NOT NULL,
        event_rank INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS creem_subscriptions_customer ON creem_subscriptions(customer_id);
    `);
    initialized.add(db);
  }
  return db;
}

export function subscriptions(customerId: string): SubscriptionState[] {
  return subscriptionDb().prepare(`
    SELECT id, plan, status, creem_event_id, current_period_end FROM creem_subscriptions
    WHERE customer_id = ? ORDER BY event_at DESC, id
  `).all(customerId) as SubscriptionState[];
}

const states = {
  "subscription.active": ["active", 0],
  "subscription.paid": ["active", 1],
  "subscription.scheduled_cancel": ["scheduled_cancel", 2],
  "subscription.canceled": ["canceled", 3],
  "subscription.expired": ["expired", 4],
} as const;

async function findPlan(productId: string): Promise<Plan | undefined> {
  const products = await Promise.all(plans.map(async (plan) => [await planProductId(plan), plan] as const));
  return products.find(([product]) => product === productId)?.[1];
}

/** A recurring checkout is a receipt only; it must never book packs or move credits. */
export async function recordPlanCheckout(checkout: CompletedCheckout, eventId: string) {
  const remoteId = idOf(checkout.customer) ?? idOf(checkout.order?.customer);
  if (!checkout.id || !remoteId || !checkout.product?.id || (checkout.order?.status && checkout.order.status !== "paid")) return;
  const db = getDb();
  const customer = db.prepare("SELECT id FROM customers WHERE creem_customer_id = ?").get(remoteId) as { id: string } | undefined;
  if (!customer || (checkout.metadata?.customer_id && checkout.metadata.customer_id !== customer.id)) return;
  if (!await findPlan(checkout.product.id)) return;
  db.transaction(() => recordSubscriptionEvent({ customerId: customer.id, receiptId: `checkout_${checkout.id}`,
    eventId, eventType: "checkout.completed", checkoutId: checkout.id, credits: 0, txId: null, euros: 0 }))();
}

export async function settleSubscription(type: SubscriptionEvent, eventId: string, object: unknown, createdAt: unknown) {
  const sub = (object && typeof object === "object" ? object : {}) as SubscriptionObject;
  const id = idOf(sub.id);
  const productId = idOf(sub.product);
  const remoteCustomerId = idOf(sub.customer);
  if (!id || !productId || !remoteCustomerId) return "invalid_subscription";
  const db = subscriptionDb();
  const customer = db.prepare("SELECT * FROM customers WHERE creem_customer_id = ?").get(remoteCustomerId) as Customer | undefined;
  if (!customer || (sub.metadata?.customer_id && sub.metadata.customer_id !== customer.id)) return "unknown_customer";
  const owner = db.prepare("SELECT customer_id FROM creem_subscriptions WHERE id = ?").get(id) as { customer_id: string } | undefined;
  if (owner && owner.customer_id !== customer.id) return "unknown_customer";
  const plan = await findPlan(productId);
  if (!plan) return "unknown_plan";

  const paid = type === "subscription.paid";
  const invoice = sub.last_transaction?.id ?? sub.last_transaction_id;
  if (paid && (!invoice || (sub.last_transaction?.status && sub.last_transaction.status !== "paid"))) return "invalid_invoice";
  const receiptId = paid ? `paid_${invoice}` : `event_${eventId}`;
  if (db.prepare("SELECT 1 FROM ledger WHERE id = ?").get(`led_sub_${receiptId}`)) return "already_settled";

  const { price_cents } = PLANS[plan];
  const credits = paid ? monthlyCredits(plan) : 0;
  const movement = paid ? await creem.credit(customer.creem_account_id, {
    amount: credits,
    reference: `subscription:${invoice}`,
    // A manual CREEM resend has a fresh event id, but the invoice/transaction id doesn't change.
    idempotency_key: `subscription:${invoice}`,
  }) : null;
  const [status, rank] = states[type];
  const updatedAt = Date.parse(sub.updated_at ?? "");
  const eventAt = Number.isFinite(updatedAt) ? updatedAt : typeof createdAt === "number" && Number.isSafeInteger(createdAt) ? createdAt : 0;
  const netCents = sub.last_transaction?.sub_total ?? sub.last_transaction?.amount ?? price_cents;
  const booked = db.transaction(() => {
    const inserted = recordSubscriptionEvent({ customerId: customer.id, receiptId, eventId, eventType: type,
      credits, txId: movement?.id ?? null, euros: paid ? netCents / 100 : 0 });
    if (!inserted) return false;
    db.prepare(`
      INSERT INTO creem_subscriptions (id, customer_id, plan, status, current_period_end, creem_event_id, event_at, event_rank)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET plan=excluded.plan, status=excluded.status,
        current_period_end=excluded.current_period_end, creem_event_id=excluded.creem_event_id,
        event_at=excluded.event_at, event_rank=excluded.event_rank
      WHERE creem_subscriptions.customer_id=excluded.customer_id
        AND (excluded.event_at > creem_subscriptions.event_at OR
          (excluded.event_at = creem_subscriptions.event_at AND excluded.event_rank >= creem_subscriptions.event_rank))
        AND (creem_subscriptions.status NOT IN ('canceled', 'expired') OR excluded.status IN ('canceled', 'expired'))
    `).run(id, customer.id, plan, status, sub.current_period_end_date ?? null, eventId, eventAt, rank);
    return true;
  }).immediate();
  return booked ? (paid ? "credited" : "subscription_updated") : "already_settled";
}
