import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GET as getBalance } from "@/app/api/v1/balance/route";
import { POST as postCustomer } from "@/app/api/v1/customers/route";
import { POST as demoItem } from "@/app/api/v1/demo/item/route";
import { GET as getLedger } from "@/app/api/v1/ledger/route";
import { POST as postTopup } from "@/app/api/v1/topup/route";
import * as creem from "@/lib/creem";
import { getDb } from "@/lib/db";
import * as ledger from "@/lib/ledger";

// With LIVE=1, fail closed before any request if the test account is not configured.
describe.runIf(process.env.LIVE === "1")("ledger against CREEM test mode", { timeout: 30_000 }, () => {
  const globals = globalThis as unknown as { partsDeskDb?: ReturnType<typeof getDb>; partsDeskPacks?: unknown };
  beforeAll(() => {
    const base = (process.env.CREEM_API_BASE || "https://test-api.creem.io/v1").replace(/\/+$/, "");
    if (base !== "https://test-api.creem.io/v1" || !process.env.CREEM_API_KEY?.startsWith("creem_test_")) {
      throw new Error("LIVE=1 requires a CREEM test key and the CREEM test API");
    }
    vi.stubEnv("DATABASE_PATH", ":memory:");
  });
  afterAll(() => {
    globals.partsDeskDb?.close();
    delete globals.partsDeskDb;
    delete globals.partsDeskPacks;
    vi.unstubAllEnvs();
  });

  const post = (path: string, body: unknown, headers: HeadersInit = {}) =>
    new Request(`http://localhost${path}`, { method: "POST", headers, body: JSON.stringify(body) });

  async function freshCustomer() {
    const run = randomUUID();
    const response = await postCustomer(post("/api/v1/customers", { email: `ledger-${run}@example.com` }));
    expect(response.status).toBe(201);
    const { api_key, customer_id } = (await response.json()) as { api_key: string; customer_id: string };
    const headers = { "x-api-key": api_key };
    const accountId = ledger.getCustomer(customer_id).creem_account_id;
    const poll = async () => {
      const response = await getBalance(new Request("http://localhost/api/v1/balance", { headers }));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return (await response.json() as { balance: number }).balance;
    };
    return { run, customer_id, accountId, headers, poll };
  }

  it("returns a real checkout at zero, then a poll sees an API grant without a webhook", async () => {
    const { run, customer_id, accountId, headers, poll } = await freshCustomer();
    expect(await poll()).toBe(0);
    // Existing charged demo route exercises the real HTTP 402 path without running the kit pipeline.
    const refused = await demoItem(post("/api/v1/demo/item", { prove: true }, headers));
    expect(refused.status).toBe(402);
    const body = await refused.json();
    expect(body).toMatchObject({ price: 1, balance: 0 });
    expect(body.checkout_url).toMatch(/^https:\/\/(www\.)?creem\.io\/test\/checkout\//);

    const checkout = await postTopup(post("/api/v1/topup", {}, headers));
    expect(checkout.status).toBe(200);
    expect(await checkout.json()).toMatchObject({
      pack: "200", credits: 200, price_eur: 19,
      checkout_url: expect.stringMatching(/^https:\/\/(www\.)?creem\.io\/test\/checkout\//),
    });
    expect(await poll()).toBe(0);
    // Simulate the effect of payment, not a payment or a webhook. No local row is written.
    await creem.credit(accountId, { amount: 200, reference: run, idempotency_key: `${run}-topup-simulation` });
    expect(await poll()).toBe(200);
    expect(ledger.entries(customer_id)).toEqual([]);
    expect(getDb().prepare("SELECT count(*) AS n FROM webhook_events").get()).toEqual({ n: 0 });
    const retried = await demoItem(post("/api/v1/demo/item", { prove: true }, headers));
    expect(retried.status).toBe(200);
    expect(await poll()).toBe(199);
  });

  it("replays a kit debit and linked reversal once each, including at the provider", async () => {
    const { run, customer_id, accountId, headers, poll } = await freshCustomer();
    await ledger.grant(customer_id, 200, `${run}-seed`);
    const itemId = `itm_${run}`;
    const price = ledger.KIT_RUN_CREDITS;
    const item = { kind: "driver", input: { mpn: "TMP105" } } as const;
    const a = await ledger.charge(customer_id, itemId, price, item);
    const b = await ledger.charge(customer_id, itemId, price, item);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    expect(await poll()).toBe(200 - price);
    if (!a.ok) throw new Error("expected a funded charge");
    const replay = await creem.debit(accountId, { amount: price, reference: itemId, idempotency_key: `debit:${itemId}` });
    expect(replay.id).toBe(a.txId);
    expect(await poll()).toBe(200 - price);

    const cause = "no acknowledge at 0x48";
    const undo = await ledger.refund(itemId, cause);
    expect(undo.ok).toBe(true);
    expect(await ledger.refund(itemId, "later retry")).toEqual(undo);
    if (!undo.ok) throw new Error("expected a reversal");
    const providerUndo = await creem.reverse(accountId, { transaction_id: a.txId });
    expect(providerUndo).toMatchObject({ id: undo.txId, reversal_of: a.txId });
    expect(await poll()).toBe(200);

    const response = await getLedger(new Request("http://localhost/api/v1/ledger", { headers }));
    expect(response.status).toBe(200);
    const { entries } = await response.json();
    expect(entries).toHaveLength(3);
    expect(entries[0]).toMatchObject({ kind: "reverse", reason: "kit_run_not_proven", reversal_of: entries[1].id,
      cause, amount: 100, amount_eur: 9.5, creem_tx_id: undo.txId });
    expect(entries[1]).toMatchObject({ kind: "debit", reason: "kit_run", reversal_of: null, cause: null,
      amount: 100, amount_eur: 9.5, creem_tx_id: a.txId });
    expect(entries[2]).toMatchObject({ kind: "topup", reason: "grant", amount: 200, amount_eur: 19 });
  });
});
