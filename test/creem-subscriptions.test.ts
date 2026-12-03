// Signed local webhook fixtures and the in-memory CREEM stand-in; no live payments.
import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as account } from "@/app/api/creem/account/route";
import { POST as checkout } from "@/app/api/creem/checkout/route";
import { POST as portal } from "@/app/api/creem/portal/route";
import { POST as webhook } from "@/app/api/creem/webhook/route";
import { planProductId, subscriptions } from "@/lib/creem-subscriptions";
import { balance, ensureCustomer, entries } from "@/lib/ledger";
import { BASE, fakeCreem } from "./fake-creem";

const globals = globalThis as typeof globalThis & { partsDeskDb?: { close(): void }; firstAckPlanIds?: unknown };
const secret = "whsec_fixture";
let provider: ReturnType<typeof fakeCreem>;

beforeEach(() => {
  provider = fakeCreem();
  vi.stubGlobal("fetch", provider.fetchMock);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("CREEM_API_KEY", "test-fixture");
  vi.stubEnv("CREEM_WEBHOOK_SECRET", secret);
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.firstAckPlanIds;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const request = (path: string, key?: string, body?: unknown) => new Request(`http://localhost/api/creem/${path}`, {
  method: body === undefined && path === "account" ? "GET" : "POST",
  headers: key ? { "x-api-key": key } : {},
  body: body === undefined ? undefined : JSON.stringify(body),
});
function deliver(eventType: string, id: string, object: unknown, signingKey = secret) {
  const body = JSON.stringify({ eventType, id, object });
  const signature = createHmac("sha256", signingKey).update(body).digest("hex");
  return webhook(new Request("http://localhost/api/creem/webhook", { method: "POST", body, headers: { "creem-signature": signature } }));
}
async function setup(plan: "maker" | "pro" = "maker") {
  const customer = await ensureCustomer("billing@example.test");
  const product = await planProductId(plan);
  return {
    customer, product,
    sub: { id: "sub_fixture", product: { id: product }, customer: { id: customer.creem_customer_id }, mode: "test",
      metadata: { customer_id: customer.id }, current_period_end_date: "2027-01-03T00:00:00Z" },
  };
}

const paid = (invoice: string, updated_at = "2026-12-03T00:00:00Z") => ({
  updated_at, last_transaction_id: invoice, last_transaction: { id: invoice, status: "paid" },
});

describe("CREEM test subscriptions", () => {
  it("creates hosted checkout against the official recurring products only", async () => {
    const { customer, product } = await setup("pro");
    const response = await checkout(request("checkout", customer.api_key, { plan: "pro", price: 1 }));
    expect(await response.json()).toMatchObject({ checkout_url: expect.stringMatching(/^https:\/\/creem.io\/test\/checkout\//) });
    expect(provider.calls.find(({ path }) => path === "/products")?.body).toMatchObject({
      name: "CIRCUIT ENGINE Pro", price: 7900, currency: "EUR", billing_type: "recurring", billing_period: "every-month", external_id: "firstack_pro_monthly",
    });
    expect(provider.calls.find(({ path }) => path === "/checkouts")?.body).toMatchObject({
      product_id: product, customer: { id: customer.creem_customer_id }, metadata: { customer_id: customer.id, plan: "pro" },
    });
    expect(provider.count("/products")).toBe(1);
  });

  it("records active/paid/canceled references, but grants only on paid (initial and renewal)", async () => {
    const { customer, sub } = await setup();
    await deliver("subscription.active", "evt_active", { ...sub, updated_at: "2026-12-03T00:00:00Z" });
    expect(await balance(customer.id)).toBe(0);
    expect(await (await deliver("subscription.paid", "evt_paid", { ...sub, ...paid("tran_first") })).json()).toMatchObject({ result: "credited" });
    expect(await (await deliver("subscription.paid", "evt_resend", { ...sub, ...paid("tran_first") })).json()).toMatchObject({ result: "already_settled" });
    await deliver("subscription.canceled", "evt_cancel", { ...sub, updated_at: "2027-01-04T00:00:00Z" });
    // The renewal happened before cancellation, but is delivered after it.
    await deliver("subscription.paid", "evt_renew", { ...sub, ...paid("tran_renew", "2027-01-03T00:00:00Z") });
    const summary = await (await account(request("account", customer.api_key))).json();
    expect(summary).toMatchObject({ balance: 400, subscriptions: [{ plan: "maker", status: "canceled", creem_event_id: "evt_cancel" }] });
    expect(summary.entries.map((row: { creem_event_id: string; amount: number }) => [row.creem_event_id, row.amount])).toEqual([
      ["evt_renew", 200], ["evt_cancel", 0], ["evt_paid", 200], ["evt_active", 0],
    ]);
    expect(provider.count("/credit")).toBe(2);
  });

  it("does not treat a subscription checkout at the pack price as a pack purchase", async () => {
    const { customer, sub, product } = await setup();
    const response = await deliver("checkout.completed", "evt_checkout", {
      id: "ch_maker", customer: sub.customer, product: { id: product, billing_type: "recurring", price: 1900 },
    });
    expect(await response.json()).toMatchObject({ result: "subscription_checkout" });
    expect(entries(customer.id)).toMatchObject([{ reason: "subscription", amount: 0, creem_event_id: "evt_checkout", creem_checkout_id: "ch_maker" }]);
    expect(provider.count("/credit")).toBe(0);
  });

  it("rejects unsigned, production, unrelated product and mismatched customer events", async () => {
    const { customer, sub } = await setup();
    expect((await deliver("subscription.paid", "evt_test", { ...sub, ...paid("tran_paid") }, "wrong")).status).toBe(401);
    expect((await deliver("subscription.paid", "evt_test", { ...sub, ...paid("tran_paid"), mode: "prod" })).status).toBe(400);
    expect(await (await deliver("subscription.paid", "evt_product", { ...sub, ...paid("tran_paid"), product: "prod_unrelated" })).json()).toMatchObject({ result: "unknown_plan" });
    expect(await (await deliver("subscription.paid", "evt_customer", { ...sub, ...paid("tran_paid"), metadata: { customer_id: "other" } })).json()).toMatchObject({ result: "unknown_customer" });
    expect(subscriptions(customer.id)).toEqual([]);
    expect(provider.count("/credit")).toBe(0);
  });

  it("requires private credentials to subscribe; management uses CREEM's own sign-in", async () => {
    const { customer } = await setup();
    expect((await account(request("account"))).status).toBe(401);
    vi.stubEnv("KIT_DEMO_API_KEY", customer.api_key);
    expect((await checkout(request("checkout", customer.api_key, { plan: "maker" }))).status).toBe(401);
    expect((await portal(request("portal", customer.api_key))).status).toBe(401);
    vi.stubEnv("KIT_DEMO_API_KEY", "other-demo-key");
    expect(await (await portal(request("portal", customer.api_key))).json()).toEqual({ customer_portal_link: "https://creem.io/portal/login" });
  });
});
