import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as creem from "@/lib/creem";

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn<typeof fetch>();
const BASE = "https://test-api.creem.io/v1";

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  fetchMock.mockImplementation(async () => reply({ id: "x", balance: "42" }));
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const sent = () => {
  const [url, init] = fetchMock.mock.calls[0];
  return {
    url,
    method: init?.method,
    headers: init?.headers as Record<string, string>,
    body: init?.body ? JSON.parse(init.body as string) : undefined,
  };
};

describe("creem", () => {
  it("creates a checkout with the API key", async () => {
    const input = { product_id: "prod_1", request_id: "r1", success_url: "https://a", metadata: { c: "1" } };
    await creem.createCheckout(input);
    expect(sent()).toMatchObject({ url: `${BASE}/checkouts`, method: "POST", body: input });
    expect(sent().headers["x-api-key"]).toBe("test-key");
  });

  it.each([
    ["createProduct", () => creem.createProduct({ name: "n", description: "d", price: 500, currency: "EUR", billing_type: "onetime" }), "/products"],
    ["createCustomer", () => creem.createCustomer({ email: "a@example.com" }), "/customers"],
    ["createAccount", () => creem.createAccount({ customer_id: "c", name: "n", unit_label: "credits" }), "/customer-credits/accounts"],
  ])("%s posts to %s", async (_name, run, path) => {
    await run();
    expect(sent()).toMatchObject({ url: `${BASE}${path}`, method: "POST" });
  });

  it.each(["debit", "credit"] as const)("%s sends the amount as a string", async (side) => {
    await creem[side]("cca_1", { amount: 3, reference: "item_1", idempotency_key: "k" });
    expect(sent().url).toBe(`${BASE}/customer-credits/accounts/cca_1/${side}`);
    expect(sent().body).toEqual({ amount: "3", reference: "item_1", idempotency_key: "k" });
  });

  it("rejects a fractional amount before calling", () => {
    expect(() => creem.debit("cca_1", { amount: 0.5, reference: "r", idempotency_key: "k" })).toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not retry a create on 5xx", async () => {
    fetchMock.mockImplementation(async () => reply({}, 500));
    await expect(creem.createCheckout({ product_id: "p" })).rejects.toMatchObject({ status: 500 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("reverses by transaction id", async () => {
    await creem.reverse("cca_1", { transaction_id: "cct_1" });
    expect(sent()).toMatchObject({ url: `${BASE}/customer-credits/accounts/cca_1/reverse`, body: { transaction_id: "cct_1" } });
  });

  it("reads the balance as a number", async () => {
    await expect(creem.getBalance("cca_1")).resolves.toBe(42);
    expect(sent()).toMatchObject({ url: `${BASE}/customer-credits/accounts/cca_1/balance`, method: "GET" });
  });
});
