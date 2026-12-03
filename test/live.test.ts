// Real calls: LIVE=1 pnpm test. CREEM writes create throwaway objects and only run against the test API.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { GET as health } from "@/app/api/health/route";
import { GET as getBalance } from "@/app/api/v1/balance/route";
import { POST as postCustomer } from "@/app/api/v1/customers/route";
import { POST as demoItem } from "@/app/api/v1/demo/item/route";
import { GET as getLedger } from "@/app/api/v1/ledger/route";
import * as creem from "@/lib/creem";
import { fetchTyped, search } from "@/lib/keenable";
import * as ledger from "@/lib/ledger";

const live = process.env.LIVE === "1";
// The ledger loop keeps its rows in a throwaway database, never in data/app.db.
if (live) process.env.DATABASE_PATH = ":memory:";
const testMode = (process.env.CREEM_API_BASE ?? "").startsWith("https://test-api.creem.io");

describe.runIf(live)("live smoke", { timeout: 120_000 }, () => {
  it("keenable search and typed fetch", async () => {
    const found = await search("ESP32-S3 datasheet", { maxResults: 1 });
    expect(found.results[0].url).toMatch(/^https?:/);
    const schema = { type: "object", properties: { heading: { type: "string" } } };
    const [page] = await fetchTyped<{ heading: string }>(["https://example.com"], schema, { maxAgeHours: 24 });
    expect(page.error).toBeUndefined();
    expect(page.structured?.heading).toBeTruthy();
  });

  it("health reports both APIs", async () => {
    await expect((await health()).json()).resolves.toEqual({ ok: true, keenable: true, creem: true });
  });

  it.runIf(testMode)("creem credits: debit, replay, reverse", async () => {
    const run = randomUUID();
    const customer = await creem.createCustomer({ email: `smoke-${run}@example.com`, name: "Smoke Test" });
    const { id } = await creem.createAccount({ customer_id: customer.id, name: `smoke-${run}`, unit_label: "credits" });
    await creem.credit(id, { amount: 10, reference: run, idempotency_key: `${run}-credit` });
    const debitInput = { amount: 3, reference: run, idempotency_key: `${run}-debit` };
    const charge = await creem.debit(id, debitInput);
    expect((await creem.debit(id, debitInput)).id).toBe(charge.id);
    expect(await creem.getBalance(id)).toBe(7);
    const undo = await creem.reverse(id, { transaction_id: charge.id });
    expect(undo.reversal_of).toBe(charge.id);
    expect(await creem.getBalance(id)).toBe(10);
    expect((await creem.reverse(id, { transaction_id: charge.id })).id).toBe(undo.id);
    expect(await creem.getBalance(id)).toBe(10);
    await expect(creem.debit(id, { amount: 1000, reference: run, idempotency_key: `${run}-over` })).rejects.toMatchObject({
      status: 422,
    });
    expect((await creem.listEntries(id)).data.length).toBeGreaterThanOrEqual(3);
  });

  it.runIf(testMode)("creem product and checkout", async () => {
    const product = await creem.createProduct({
      name: "Parts Desk smoke test",
      description: "Throwaway test product",
      price: 500,
      currency: "EUR",
      billing_type: "onetime",
    });
    const checkout = await creem.createCheckout({
      product_id: product.id,
      request_id: randomUUID(),
      success_url: "https://example.com/ok",
      metadata: { smoke: true },
    });
    expect(checkout.checkout_url).toMatch(/^https:/);
  });

  it.runIf(testMode)("ledger loop: sign up, credit, proven, unproven, drain, 402", async () => {
    const signup = await postCustomer(
      new Request("http://localhost/api/v1/customers", { method: "POST", body: JSON.stringify({ email: `ledger-${randomUUID()}@example.com` }) }),
    );
    expect(signup.status).toBe(201);
    const { api_key, customer_id } = (await signup.json()) as { api_key: string; customer_id: string };
    const headers = { "x-api-key": api_key };
    const balance = async () => ((await (await getBalance(new Request("http://localhost/api/v1/balance", { headers }))).json()) as { balance: number }).balance;
    const item = (prove: boolean) =>
      demoItem(new Request("http://localhost/api/v1/demo/item", { method: "POST", headers, body: JSON.stringify({ prove }) }));

    expect(await balance()).toBe(0);
    await ledger.grant(customer_id, 3, `live-${randomUUID()}`);
    expect(await balance()).toBe(3);

    const proven = (await (await item(true)).json()) as { charged: boolean; balance: number };
    expect(proven).toMatchObject({ charged: true, balance: 2 });
    expect(await balance()).toBe(2);

    const unproven = (await (await item(false)).json()) as { charged: boolean; item: { id: string } };
    expect(unproven.charged).toBe(false);
    expect(await balance()).toBe(2);
    const { entries } = (await (await getLedger(new Request("http://localhost/api/v1/ledger", { headers }))).json()) as {
      entries: { kind: string; item_id: string | null; creem_tx_id: string | null }[];
    };
    const reversal = entries.find((entry) => entry.kind === "reverse" && entry.item_id === unproven.item.id);
    expect(reversal?.creem_tx_id).toMatch(/^cct_/);
    // CREEM agrees: the reversal is a real transaction, and reversing again returns the same one.
    const again = await creem.reverse(ledger.getCustomer(customer_id).creem_account_id, {
      transaction_id: entries.find((entry) => entry.kind === "debit" && entry.item_id === unproven.item.id)!.creem_tx_id!,
    });
    expect(again.id).toBe(reversal?.creem_tx_id);
    expect(await balance()).toBe(2);

    expect(await ledger.charge(customer_id, `itm_drain_${randomUUID()}`, 2, { kind: "demo", input: { drain: true } })).toMatchObject({ ok: true });
    expect(await balance()).toBe(0);

    const refused = await item(true);
    expect(refused.status).toBe(402);
    const body = (await refused.json()) as { error: { code: string }; balance: number; checkout_url: string };
    expect(body).toMatchObject({ error: { code: "payment_required" }, balance: 0 });
    expect(body.checkout_url).toMatch(/^https:\/\/(www\.)?creem\.io\/test\/checkout\//);
    expect(entries.length + 1).toBe(ledger.entries(customer_id).length);
  });
});
