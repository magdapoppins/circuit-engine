// An in-memory stand-in for the CREEM test API, behaving as docs/creem-notes.md records it:
// idempotent debit, reverse returns the first reversal, 422 insufficient_balance, product upsert by external_id.
export const BASE = "https://test-api.creem.io/v1";

interface Tx {
  id: string;
  reference: string;
  idempotency_key: string;
  reversal_of: string | null;
  account: string;
  side: "debit" | "credit";
  amount: number;
}

export function fakeCreem({ checkoutBase = "https://creem.io/test/checkout" } = {}) {
  let seq = 0;
  const next = (prefix: string) => `${prefix}_${++seq}`;
  const customers = new Map<string, { id: string; email: string }>();
  const accounts = new Map<string, { id: string; customer_id: string; name: string; balance: number }>();
  const txs: Tx[] = [];
  const products = new Map<string, string>();
  const calls: { method: string; path: string; body: Record<string, unknown> }[] = [];
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const shape = (tx: Tx) => ({
    id: tx.id,
    reference: tx.reference,
    idempotency_key: tx.idempotency_key,
    reversal_of: tx.reversal_of,
    entries: [{ id: `cce_${tx.id}`, transaction_id: tx.id, account_id: tx.account, side: tx.side, amount: String(tx.amount) }],
  });

  const fetchMock: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(/^\/v1/, "");
    const method = init?.method ?? "GET";
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
    calls.push({ method, path, body });

    if (path === "/customers" && method === "GET") {
      const found = [...customers.values()].find((customer) => customer.email === url.searchParams.get("email"));
      return found ? reply(found) : reply({ status: 404, message: ["Customer not found"] }, 404);
    }
    if (path === "/customers") {
      const customer = { id: next("cust"), email: String(body.email) };
      customers.set(customer.id, customer);
      return reply(customer);
    }
    if (path === "/customer-credits/accounts" && method === "GET") {
      return reply({ data: [...accounts.values()].filter((a) => a.customer_id === url.searchParams.get("customer_id")) });
    }
    if (path === "/customer-credits/accounts") {
      if ([...accounts.values()].some((a) => a.customer_id === body.customer_id && a.name === body.name)) return reply({}, 409);
      const account = { id: next("cca"), customer_id: String(body.customer_id), name: String(body.name), balance: 0 };
      accounts.set(account.id, account);
      return reply({ ...account, status: "active" }, 201);
    }
    if (path === "/products") {
      const key = String(body.external_id);
      if (!products.has(key)) products.set(key, next("prod"));
      return reply({ id: products.get(key), price: body.price });
    }
    if (path === "/checkouts") {
      const id = next("ch");
      return reply({ id, status: "pending", checkout_url: `${checkoutBase}/${body.product_id}/${id}` });
    }
    const match = path.match(/^\/customer-credits\/accounts\/([^/]+)\/(balance|debit|credit|reverse)$/);
    const account = match && accounts.get(match[1]);
    if (!match || !account) return reply({ error: { code: "not_found" } }, 404);
    const action = match[2];
    if (action === "balance") return reply({ balance: String(account.balance) });
    if (action === "reverse") {
      const original = txs.find((tx) => tx.id === body.transaction_id);
      if (!original) return reply({ error: { code: "not_found" } }, 404);
      const earlier = txs.find((tx) => tx.reversal_of === original.id);
      if (earlier) return reply(shape(earlier), 201);
      const undo: Tx = {
        id: next("cct"),
        reference: original.reference,
        idempotency_key: `rev_${original.idempotency_key}`,
        reversal_of: original.id,
        account: account.id,
        side: original.side === "debit" ? "credit" : "debit",
        amount: original.amount,
      };
      account.balance += undo.side === "credit" ? undo.amount : -undo.amount;
      txs.push(undo);
      return reply(shape(undo), 201);
    }
    const repeat = txs.find((tx) => tx.account === account.id && tx.idempotency_key === body.idempotency_key);
    if (repeat) return reply(shape(repeat), 201);
    const amount = Number(body.amount);
    if (action === "debit" && amount > account.balance) {
      return reply({ error: { type: "invalid_request_error", code: "insufficient_balance", message: "Insufficient balance" } }, 422);
    }
    const tx: Tx = {
      id: next("cct"),
      reference: String(body.reference),
      idempotency_key: String(body.idempotency_key),
      reversal_of: null,
      account: account.id,
      side: action as "debit" | "credit",
      amount,
    };
    account.balance += action === "credit" ? amount : -amount;
    txs.push(tx);
    return reply(shape(tx), 201);
  };

  return {
    fetchMock,
    calls,
    count: (suffix: string) => calls.filter((call) => call.method === "POST" && call.path.endsWith(suffix)).length,
    /** A credit CREEM makes by itself, as a product's customerCredits feature would. */
    grantOutside(accountId: string, amount: number) {
      accounts.get(accountId)!.balance += amount;
    },
  };
}
