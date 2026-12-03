import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as webhook } from "@/app/api/creem/webhook/route";
import { GET as getBalance } from "@/app/api/v1/balance/route";
import { POST as postCustomer } from "@/app/api/v1/customers/route";
import { POST as demoItem } from "@/app/api/v1/demo/item/route";
import { GET as getLedger } from "@/app/api/v1/ledger/route";
import { POST as postTopup } from "@/app/api/v1/topup/route";
import { getDb } from "@/lib/db";
import * as ledger from "@/lib/ledger";
import { BASE, fakeCreem } from "./fake-creem";

const SECRET = "whsec_test";
const globals = globalThis as unknown as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
let creem: ReturnType<typeof fakeCreem>;

beforeEach(() => {
  creem = fakeCreem();
  vi.stubGlobal("fetch", creem.fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("CREEM_WEBHOOK_SECRET", SECRET);
  vi.stubEnv("CREEM_GRANT_WAIT_MS", "0");
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = (path: string, key: string) => new Request(`http://localhost${path}`, { headers: { "x-api-key": key } });

async function customerWith(credits: number) {
  const customer = await ledger.ensureCustomer(`c${Math.random()}@example.com`);
  if (credits > 0) await ledger.grant(customer.id, credits, "seed");
  return customer;
}
const demo = { kind: "demo", input: {} } as const;

describe("ledger", () => {
  it("makes a customer once, with a pd_ key and a CREEM account", async () => {
    const first = await ledger.ensureCustomer("A@Example.com");
    const again = await ledger.ensureCustomer("a@example.com");
    expect(first.api_key).toMatch(/^pd_[0-9a-f]{48}$/);
    expect(first.creem_customer_id).toMatch(/^cust_/);
    expect(first.creem_account_id).toMatch(/^cca_/);
    expect(again).toEqual(first);
    expect(creem.count("/customers")).toBe(1);
  });

  it("charges an item once however often it is asked", async () => {
    const customer = await customerWith(5);
    const first = await ledger.charge(customer.id, "itm_1", 2, demo);
    const again = await ledger.charge(customer.id, "itm_1", 2, demo);
    expect(first).toEqual({ ok: true, txId: expect.stringMatching(/^cct_/) });
    expect(again).toEqual(first);
    expect(await ledger.balance(customer.id)).toBe(3);
    expect(ledger.entries(customer.id).filter((entry) => entry.kind === "debit")).toHaveLength(1);
  });

  it("books a single debit and reversal under concurrent retries", async () => {
    const customer = await customerWith(200);
    const other = await customerWith(200);
    const price = ledger.KIT_RUN_CREDITS;
    const [first, retry, collision] = await Promise.allSettled([
      ledger.charge(customer.id, "same_job", price, demo),
      ledger.charge(customer.id, "same_job", price, demo),
      ledger.charge(other.id, "same_job", price, demo),
    ]);
    expect(first).toMatchObject({ status: "fulfilled", value: { ok: true } });
    expect(retry).toEqual(first);
    expect(collision).toMatchObject({ status: "rejected", reason: expect.any(Error) });
    expect(await ledger.balance(customer.id)).toBe(100);
    expect(await ledger.balance(other.id)).toBe(200);
    const [undo, duplicate] = await Promise.all([
      ledger.refund("same_job", "no acknowledge at 0x48"),
      ledger.refund("same_job", "no acknowledge at 0x48"),
    ]);
    expect(undo).toMatchObject({ ok: true });
    expect(duplicate).toEqual(undo);
    expect(await ledger.balance(customer.id)).toBe(200);
    expect(ledger.entries(customer.id).map((entry) => entry.reason)).toEqual(["kit_run_not_proven", "kit_run", "grant"]);
  });

  it("recovers a debit whose row was lost: CREEM's idempotency key returns the same transaction", async () => {
    const customer = await customerWith(5);
    const first = await ledger.charge(customer.id, "itm_1", 2, demo);
    getDb().prepare("DELETE FROM ledger WHERE item_id = 'itm_1'").run();
    expect(await ledger.charge(customer.id, "itm_1", 4)).toEqual(first);
    expect(await ledger.balance(customer.id)).toBe(3);
    expect(ledger.entries(customer.id)[0]).toMatchObject({ kind: "debit", amount: 2 });
  });

  it("refunds twice = once", async () => {
    const customer = await customerWith(5);
    await ledger.charge(customer.id, "itm_1", 2, demo);
    const first = await ledger.refund("itm_1");
    const again = await ledger.refund("itm_1");
    expect(first).toEqual({ ok: true, txId: expect.stringMatching(/^cct_/) });
    expect(again).toEqual(first);
    expect(creem.count("/reverse")).toBe(1);
    expect(await ledger.balance(customer.id)).toBe(5);
    const rows = ledger.entries(customer.id);
    expect(rows.map((row) => row.kind)).toEqual(["reverse", "debit", "topup"]);
    expect(rows[0]).toMatchObject({ item_id: "itm_1", amount: 2, item: { kind: "demo" } });
    expect(getDb().prepare("SELECT charged FROM items WHERE id = 'itm_1'").get()).toEqual({ charged: 0 });
  });

  it("refund of an item that was never charged does nothing", async () => {
    expect(await ledger.refund("itm_none")).toEqual({ ok: false, reason: "not_charged" });
  });

  it("refuses a charge the balance does not cover and leaves nothing behind", async () => {
    const customer = await customerWith(1);
    const result = await ledger.charge(customer.id, "itm_big", 3, demo);
    expect(result).toEqual({ ok: false, reason: "insufficient_balance", checkout_url: expect.stringMatching(/^https:/) });
    expect(getDb().prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 0 });
    expect(ledger.entries(customer.id).map((row) => row.kind)).toEqual(["topup"]);
  });

  it("repeated 402s reuse one open checkout and leave no pending debit behind", async () => {
    const customer = await customerWith(0);
    const first = await ledger.charge(customer.id, "itm_a", 20, demo);
    const again = await ledger.charge(customer.id, "itm_b", 20, demo);
    const retry = await ledger.charge(customer.id, "itm_a", 20, demo);
    expect(first.ok).toBe(false);
    if (first.ok || again.ok || retry.ok) throw new Error("expected 402s");
    expect(again.checkout_url).toBe(first.checkout_url);
    expect(retry.checkout_url).toBe(first.checkout_url);
    expect(creem.count("/checkouts")).toBe(1);
    expect(getDb().prepare("SELECT count(*) AS n FROM ledger_pending_debit").get()).toEqual({ n: 0 });
  });

  it("a paid or expired checkout is not reused", async () => {
    const customer = await customerWith(0);
    const first = await ledger.charge(customer.id, "itm_a", 20, demo);
    if (first.ok) throw new Error("expected a 402");
    const checkoutId = first.checkout_url.split("/").pop()!;
    creem.grantOutside(customer.creem_account_id, 200);
    await ledger.settleCheckout({ id: checkoutId, metadata: { customer_id: customer.id, pack: "200" } });
    await ledger.charge(customer.id, "itm_spend", 200, demo); // spend it all again
    const afterPaid = await ledger.charge(customer.id, "itm_b", 20, demo);
    if (afterPaid.ok) throw new Error("expected a 402");
    expect(afterPaid.checkout_url).not.toBe(first.checkout_url);
    vi.stubEnv("CHECKOUT_REUSE_MS", "0");
    const afterExpiry = await ledger.charge(customer.id, "itm_c", 20, demo);
    if (afterExpiry.ok) throw new Error("expected a 402");
    expect(afterExpiry.checkout_url).not.toBe(afterPaid.checkout_url);
    expect(creem.count("/checkouts")).toBe(3);
  });

  it("keeps the original debit's euro amount after a purchase at another rate", async () => {
    const customer = await customerWith(0);
    const buy = (pack: ledger.Pack, id: string) => {
      // CREEM grants a paid pack's credits itself; the app only records the purchase.
      creem.grantOutside(customer.creem_account_id, ledger.PACKS[pack].credits);
      return ledger.settleCheckout({ id, metadata: { customer_id: customer.id, pack } });
    };
    await buy("600", "ch_large");
    const price = ledger.KIT_RUN_CREDITS;
    await ledger.charge(customer.id, "itm_1", price, demo);
    await buy("200", "ch_default");
    await ledger.refund("itm_1", "no acknowledge at 0x48");
    const [reverse, secondPack, debit, firstPack] = ledger.entries(customer.id);
    expect(firstPack).toMatchObject({ reason: "topup", amount: 600, amount_eur: 49 });
    expect(secondPack).toMatchObject({ reason: "topup", amount: 200, amount_eur: 19 });
    expect(debit).toMatchObject({ reason: "kit_run", amount: 100, amount_eur: 8.17 });
    expect(reverse).toMatchObject({ reason: "kit_run_not_proven", reversal_of: debit.id, amount_eur: 8.17 });
  });

  it("withCharge preserves the gate's cause and nets zero on compiled but unproven work", async () => {
    const customer = await customerWith(200);
    const result = await ledger.withCharge(customer, "itm_1", ledger.KIT_RUN_CREDITS, () => ({
      compiled: true, proven: false, cause: "no acknowledge at 0x48",
    }), demo);
    expect(result).toMatchObject({ paid: true, charged: false });
    expect(await ledger.balance(customer.id)).toBe(200);
    const response = await getLedger(get("/api/v1/ledger", customer.api_key));
    const { entries: [reverse, debit, grant] } = await response.json();
    expect(reverse).toMatchObject({ reason: "kit_run_not_proven", reversal_of: debit.id,
      cause: "no acknowledge at 0x48", amount_eur: 9.5 });
    expect(debit).toMatchObject({ reason: "kit_run", reversal_of: null, cause: null, amount_eur: 9.5 });
    expect(grant).toMatchObject({ reason: "grant", amount_eur: 19 });
  });

  it("a reversal that fails is queued and settled before the customer's next debit", async () => {
    const customer = await customerWith(200);
    await ledger.charge(customer.id, "itm_lost", 100, demo);
    const real = creem.fetchMock;
    let failing = true;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) =>
      failing && String(input).endsWith("/reverse") ? new Response(JSON.stringify({ error: "unavailable" }), { status: 503 }) : real(input, init));
    await expect(ledger.refund("itm_lost", "no acknowledge at 0x48")).rejects.toThrow();
    expect(await ledger.balance(customer.id)).toBe(100);
    expect(getDb().prepare("SELECT item_id, cause, attempts FROM ledger_pending_refund").all())
      .toEqual([{ item_id: "itm_lost", cause: "no acknowledge at 0x48", attempts: 1 }]);
    failing = false;
    await ledger.charge(customer.id, "itm_next", 20, demo); // settles the queue first
    expect(await ledger.balance(customer.id)).toBe(180);
    expect(getDb().prepare("SELECT count(*) AS n FROM ledger_pending_refund").get()).toEqual({ n: 0 });
    expect(ledger.entries(customer.id).find((e) => e.kind === "reverse")).toMatchObject({ reason: "kit_run_not_proven", cause: "no acknowledge at 0x48" });
  });

  it("withCharge reverses when the work throws", async () => {
    const customer = await customerWith(2);
    await expect(
      ledger.withCharge(customer, "itm_1", 1, async (): Promise<{ proven: boolean }> => { throw new Error("boom"); }, demo),
    ).rejects.toThrow("boom");
    expect(await ledger.balance(customer.id)).toBe(2);
    expect(ledger.entries(customer.id)[0].kind).toBe("reverse");
  });
});

describe("routes", () => {
  it("signs up, and does not hand out an existing key", async () => {
    const created = await postCustomer(post("/api/v1/customers", { email: "new@example.com" }));
    expect(created.status).toBe(201);
    expect((await created.json()).api_key).toMatch(/^pd_/);
    expect((await postCustomer(post("/api/v1/customers", { email: "new@example.com" }))).status).toBe(409);
    expect((await postCustomer(post("/api/v1/customers", { email: "nope" }))).status).toBe(400);
  });

  it("wants a valid x-api-key", async () => {
    expect((await getBalance(get("/api/v1/balance", "pd_wrong"))).status).toBe(401);
    expect((await getLedger(get("/api/v1/ledger", "pd_wrong"))).status).toBe(401);
    expect((await demoItem(post("/api/v1/demo/item", { prove: true }))).status).toBe(401);
  });

  it("demo item: proven is charged, unproven is charged and reversed", async () => {
    const customer = await customerWith(3);
    const key = { "x-api-key": customer.api_key };
    const proven = await (await demoItem(post("/api/v1/demo/item", { prove: true }, key))).json();
    expect(proven).toMatchObject({ charged: true, balance: 2, item: { status: "done", verdict: { charged: true } } });
    const unproven = await (await demoItem(post("/api/v1/demo/item", { prove: false }, key))).json();
    expect(unproven).toMatchObject({ charged: false, balance: 2, item: { verdict: { status: "unknown", charged: false } } });
    expect(await (await getBalance(get("/api/v1/balance", customer.api_key))).json()).toEqual({ balance: 2, unit: "credits" });
    const { entries } = await (await getLedger(get("/api/v1/ledger", customer.api_key))).json();
    expect(entries.map((entry: { kind: string }) => entry.kind)).toEqual(["reverse", "debit", "debit", "topup"]);
    expect(entries[0]).toMatchObject({ item_id: unproven.item.id, amount: 1, item: { kind: "demo", input: { prove: false } } });
  });

  it("402 with a checkout_url when the balance is empty", async () => {
    const customer = await customerWith(0);
    const response = await demoItem(post("/api/v1/demo/item", { prove: true }, { "x-api-key": customer.api_key }));
    expect(response.status).toBe(402);
    const body = await response.json();
    expect(body).toMatchObject({ error: "payment_required", credits_needed: 1, price: 1, required: 1, balance: 0, retry_after_payment: true });
    expect(body.checkout_url).toMatch(/^https:\/\/creem\.io\/test\/checkout\//);
    expect(body.topup.checkout_url).toBe(body.checkout_url);
    expect(getDb().prepare("SELECT count(*) AS n FROM items").get()).toEqual({ n: 0 });
  });

  it("topup returns a checkout for the pack; without a key an email makes the customer", async () => {
    const customer = await customerWith(0);
    const known = await (await postTopup(post("/api/v1/topup", { pack: "600" }, { "x-api-key": customer.api_key }))).json();
    expect(known).toMatchObject({ pack: "600", credits: 600, checkout_id: expect.stringMatching(/^ch_/) });
    expect(known.api_key).toBeUndefined();
    expect(creem.calls.find((call) => call.path === "/products")?.body).toMatchObject({
      name: "CIRCUIT ENGINE 600 credits",
      description: "600 credits for CIRCUIT ENGINE. You pay only when a run passes.",
      external_id: "parts_desk_pack_600",
    });
    const checkout = creem.calls.find((call) => call.path === "/checkouts")!;
    expect(checkout.body).toMatchObject({ customer: { id: customer.creem_customer_id }, metadata: { customer_id: customer.id, pack: "600" } });

    const fresh = await (await postTopup(post("/api/v1/topup", { credits: 100, email: "buyer@example.com" }))).json();
    expect(fresh).toMatchObject({ pack: "200", api_key: expect.stringMatching(/^pd_/) });
    expect((await postTopup(post("/api/v1/topup", {}))).status).toBe(401);
    expect((await postTopup(post("/api/v1/topup", { pack: "7" }, { "x-api-key": customer.api_key }))).status).toBe(400);
  });
});

describe("webhook", () => {
  const sign = (raw: string, secret = SECRET) => createHmac("sha256", secret).update(raw).digest("hex");
  const completed = (customer: ledger.Customer, id = "evt_1", checkout = "ch_paid") =>
    JSON.stringify({
      id,
      eventType: "checkout.completed",
      object: {
        id: checkout,
        order: { id: `ord_${checkout}`, customer: customer.creem_customer_id },
        product: { id: "prod_1", price: 1900 },
        metadata: { customer_id: customer.id, pack: "200" },
      },
    });
  const deliver = (raw: string, signature = sign(raw)) => webhook(post("/api/creem/webhook", raw, { "creem-signature": signature }));

  it("rejects a bad or missing signature and changes nothing", async () => {
    const customer = await customerWith(0);
    const raw = completed(customer);
    expect((await deliver(raw, sign(raw, "whsec_other"))).status).toBe(401);
    expect((await deliver(raw, sign(`${raw} `))).status).toBe(401);
    expect((await webhook(post("/api/creem/webhook", raw))).status).toBe(401);
    expect(await ledger.balance(customer.id)).toBe(0);
  });

  it("records a paid checkout and leaves the credit to CREEM, even when its grant lands late", async () => {
    const customer = await customerWith(0);
    const response = await deliver(completed(customer));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ received: true, result: "granted_by_creem" });
    expect(creem.count("/credit")).toBe(0);
    creem.grantOutside(customer.creem_account_id, 200); // CREEM's own grant, after our webhook ran
    expect(await ledger.balance(customer.id)).toBe(200);
    expect(ledger.entries(customer.id)).toHaveLength(1);
    expect(ledger.entries(customer.id)[0]).toMatchObject({ kind: "topup", amount: 200, creem_tx_id: null, item_id: null });
  });

  it("a replayed event, or a new event for the same checkout, records nothing more", async () => {
    const customer = await customerWith(0);
    await deliver(completed(customer));
    expect(await (await deliver(completed(customer))).json()).toEqual({ received: true, duplicate: true });
    expect(await (await deliver(completed(customer, "evt_2"))).json()).toEqual({ received: true, result: "already_settled" });
    expect(creem.count("/credit")).toBe(0);
    expect(ledger.entries(customer.id)).toHaveLength(1);
  });

  it("two copies of one event arriving together settle once", async () => {
    vi.stubEnv("CREEM_SELF_CREDIT", "1"); // the only path that writes to CREEM, so a double settle would show
    const customer = await customerWith(0);
    const raw = completed(customer);
    const results = await Promise.all([deliver(raw), deliver(raw)].map(async (r) => (await r).json()));
    expect(results).toContainEqual({ received: true, duplicate: true });
    expect(results).toContainEqual({ received: true, result: "credited" });
    expect(creem.count("/credit")).toBe(1);
    expect(await ledger.balance(customer.id)).toBe(200);
  });

  it("with CREEM_SELF_CREDIT=1 credits a pack CREEM did not grant, keyed by order id", async () => {
    vi.stubEnv("CREEM_SELF_CREDIT", "1");
    const customer = await customerWith(0);
    expect(await (await deliver(completed(customer))).json()).toEqual({ received: true, result: "credited" });
    expect(await ledger.balance(customer.id)).toBe(200);
    expect(creem.calls.find((call) => call.path.endsWith("/credit"))!.body).toMatchObject({ amount: "200", idempotency_key: "ord_ch_paid" });
  });

  it("with CREEM_SELF_CREDIT=1 does not credit again when CREEM granted the pack itself", async () => {
    vi.stubEnv("CREEM_SELF_CREDIT", "1");
    const customer = await customerWith(0);
    creem.grantOutside(customer.creem_account_id, 200);
    expect(await (await deliver(completed(customer))).json()).toEqual({ received: true, result: "granted_by_creem" });
    expect(await ledger.balance(customer.id)).toBe(200);
    expect(creem.count("/credit")).toBe(0);
    expect(ledger.entries(customer.id)[0]).toMatchObject({ kind: "topup", amount: 200, creem_tx_id: null });
  });

  it("logs other events without acting", async () => {
    const raw = JSON.stringify({ id: "evt_9", eventType: "credits.granted", object: {} });
    expect(await (await deliver(raw)).json()).toEqual({ received: true, result: "logged" });
  });
});
