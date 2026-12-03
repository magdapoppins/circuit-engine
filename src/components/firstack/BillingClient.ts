import { isPlan, monthlyCredits, type Plan } from "@/lib/creem-plans";
import { normalizeLedger } from "@/lib/ui/kitClient";
import type { LedgerRow } from "@/lib/ui/kitTypes";

export { PLANS, type Plan } from "@/lib/creem-plans";
export type Pack = "200" | "600";
export type Purchase = { plan: Plan } | { pack: Pack };

export interface BillingSubscription {
  id: string;
  plan: Plan;
  status: string;
  creem_event_id: string | null;
  current_period_end: string | null;
}

export interface BillingSnapshot {
  balance: number;
  entries: LedgerRow[];
  subscriptions: BillingSubscription[];
}

export interface BillingCheckout {
  purchase: Purchase;
  url: string;
  id: string | null;
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown) => typeof value === "string" && value.trim() ? value : null;

async function request(path: string, key: string, action: string, options: { body?: Purchase; post?: boolean; signal?: AbortSignal } = {}) {
  const { body, post, signal } = options;
  const response = await fetch(path, {
    method: post ? "POST" : "GET",
    cache: "no-store",
    credentials: "same-origin",
    headers: { "x-api-key": key, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8_000)]) : AbortSignal.timeout(8_000),
    redirect: "error",
  });
  if (response.status === 401 || response.status === 403) {
    throw new Error("This action needs a private account key. Shared demo keys are not supported.");
  }
  if (response.status === 409) throw new Error("This account already has an active test plan. Manage it in the CREEM portal.");
  if (!response.ok) throw new Error(`${action} is unavailable (HTTP ${response.status}). Try again.`);
  return record(await response.json().catch(() => null));
}

function hostedUrl(value: unknown, action: "checkout" | "portal") {
  if (typeof value === "string") {
    try {
      const url = new URL(value);
      if (url.protocol === "https:" && !url.username && !url.password && /(^|\.)creem\.io$/.test(url.hostname)
        && (action !== "checkout" || url.pathname.startsWith("/test/checkout/"))) return url.href;
    } catch { /* Missing or malformed provider URL. */ }
  }
  throw new Error(`CREEM did not return a valid ${action} link. Try again.`);
}

export async function fetchBillingAccount(key: string, signal?: AbortSignal): Promise<BillingSnapshot> {
  const body = await request("/api/creem/account", key, "The billing account", { signal });
  if (typeof body.balance !== "number" || !Number.isFinite(body.balance) || !Array.isArray(body.entries) || !Array.isArray(body.subscriptions)) {
    throw new Error("The billing account returned an incomplete receipt. Try again.");
  }
  const subscriptions = body.subscriptions.flatMap((raw): BillingSubscription[] => {
    const s = record(raw);
    const id = text(s.id);
    const status = text(s.status);
    if (!id || !status || !isPlan(s.plan)) return [];
    return [{ id, plan: s.plan, status, creem_event_id: text(s.creem_event_id), current_period_end: text(s.current_period_end) }];
  });
  return { balance: body.balance, entries: normalizeLedger(body), subscriptions };
}

export async function createBillingCheckout(key: string, purchase: Purchase, signal?: AbortSignal): Promise<BillingCheckout> {
  const path = "plan" in purchase ? "/api/creem/checkout" : "/api/v1/topup";
  const body = await request(path, key, "CREEM test checkout", { body: purchase, post: true, signal });
  return { purchase, url: hostedUrl(body.checkout_url, "checkout"), id: text(body.checkout_id) };
}

export async function fetchBillingPortal(key: string, signal?: AbortSignal) {
  const body = await request("/api/creem/portal", key, "The CREEM portal", { post: true, signal });
  return hostedUrl(body.customer_portal_link, "portal");
}

export function observedCheckout(checkout: BillingCheckout, before: BillingSnapshot, after: BillingSnapshot) {
  const { purchase } = checkout;
  if (after.balance <= before.balance) return false;
  if ("pack" in purchase) {
    return checkout.id !== null && after.entries.some((row) => row.kind === "topup" && row.creem_checkout_id === checkout.id);
  }
  // A plan's lifecycle can appear before payment. Only a new paid receipt counts;
  // it is account activity, not proof this particular checkout was paid.
  return after.entries.some((row) => row.creem_event_type === "subscription.paid" && row.amount === monthlyCredits(purchase.plan)
    && !before.entries.some((previous) => previous.id === row.id));
}
