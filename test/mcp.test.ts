import { describe, expect, it } from "vitest";
import { firstAckBalance, firstAckKit, partsDeskDriver, type Config } from "@/mcp/client";
import { kitFixture, PAYMENT, PLAYBACK_CHECKOUT, PLAYBACK_MPN, PLAYBACK_CREDITS } from "@/mcp/playback";

type Handler = (path: string, init: RequestInit) => { status: number; body: unknown };
function cfgWith(handler: Handler): Config & { calls: string[] } {
  const calls: string[] = [];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    calls.push(`${init.method} ${path}`);
    expect(new Headers(init.headers).get("x-api-key")).toBe("fixture-key");
    const { body, status } = handler(path, init);
    return typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status });
  };
  return { baseUrl: "https://api.example.invalid", apiKey: "fixture-key", fetch: fetchImpl, pollIntervalMs: 1, calls };
}
const ID = "kit_0000000000000001";
const POST = "POST /api/v1/kit";
const POLL = `/api/v1/kit/${ID}`;
const args = { mpn: PLAYBACK_MPN };

describe("firstack_kit", () => {
  it("submits once; polls the kit envelope and returns sourced artifacts and real billing fields", async () => {
    const f = kitFixture(ID);
    const final = f.terminal.job.result;
    Object.assign(final, { raw_sources: "MUST NOT BE RETURNED" });
    Object.assign(final.facts.driver.worked_examples[0], { quote: "MUST NOT BE RETURNED" });
    Object.assign(final.facts.driver, { raw_runs: ["MUST NOT BE RETURNED"] });
    let polls = 0;
    const cfg = cfgWith((path, init) => {
      if (path === "/api/v1/kit") {
        expect(JSON.parse(String(init.body))).toEqual(args);
        expect(init.redirect).toBe("error");
        return { status: 202, body: f.accepted };
      }
      expect(path).toBe(POLL);
      expect(init.method).toBe("GET");
      return { status: 200, body: ++polls === 1 ? f.running : f.terminal };
    });
    const out = await firstAckKit(cfg, args);
    expect(out.isError).toBe(false);
    expect(out.text).toContain("PROVEN IN SIMULATION");
    expect(out.data).toMatchObject({
      proven: true, verdict: final.evidence.verdict, reason: final.evidence.verdict, job_id: ID,
      files: final.driver.files, circuit: final.circuit, ato: final.ato, svg: final.svg,
      facts: { driver: { source_url: final.facts.driver.source_url, fetched_at: final.facts.driver.fetched_at } },
      gate: { firstContact: { pass: true } }, billing: f.terminal.ledger,
    });
    expect(JSON.stringify(out)).not.toContain("MUST NOT BE RETURNED");
    expect(cfg.calls).toEqual([POST, `GET ${POLL}`, `GET ${POLL}`]);
  });

  it("returns the failing draft, specific gate reason and confirmed mutation reversal", async () => {
    const f = kitFixture(ID, "flip-strap");
    const cfg = cfgWith((path, init) => {
      if (path !== "/api/v1/kit") return { status: 200, body: f.terminal };
      expect(JSON.parse(String(init.body))).toEqual({ ...args, mutate: "flip-strap" });
      return { status: 202, body: f.accepted };
    });
    const out = await firstAckKit(cfg, { ...args, mutate: "flip-strap" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Debit reversed");
    expect(out.data).toMatchObject({ proven: false, reason: expect.stringContaining("No ACK"), files: f.terminal.job.result.driver.files, billing: f.terminal.ledger });
  });

  it("tells the human to pay, shows the link, and returns exact retry args without any automatic POST", async () => {
    const cfg = cfgWith(() => ({ status: 402, body: PAYMENT }));
    const mutation = { ...args, mutate: "flip-strap" as const };
    const out = await firstAckKit(cfg, mutation);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Nothing was debited");
    expect(out.text).toContain("ask them to pay");
    expect(out.text).toContain("exactly these arguments");
    expect(out.data).toMatchObject({ status: "payment_required", checkout_url: PLAYBACK_CHECKOUT, required: PLAYBACK_CREDITS, debited: false, retry_args: mutation });
    expect(cfg.calls).toEqual([POST]);
  });

  it("keeps the driver alias on the kit endpoint and accepts legacy fields without retrying", async () => {
    const old = { ...args, manufacturer: "demo", datasheet_url: "https://maker.example.invalid/part.pdf", target: "esp32", wait_seconds: 30 };
    const cfg = cfgWith((_path, init) => {
      expect(JSON.parse(String(init.body))).toEqual({ ...args });
      return { status: 402, body: { price: PLAYBACK_CREDITS, topup: PAYMENT.topup } };
    });
    const out = await partsDeskDriver(cfg, old);
    expect(out.data).toMatchObject({ retry_args: old, checkout_url: PLAYBACK_CHECKOUT, required: PLAYBACK_CREDITS });
    expect(cfg.calls).toEqual([POST]);
    expect((await partsDeskDriver(cfg, { ...args, target: "other" })).isError).toBe(true);
    expect(cfg.calls).toEqual([POST]);
  });

  it("does not fall back, retry an ambiguous submission, or follow an arbitrary poll URL", async () => {
    const missing = cfgWith(() => ({ status: 404, body: "Not found" }));
    expect((await firstAckKit(missing, args)).isError).toBe(true);
    expect(missing.calls).toEqual([POST]);
    const lost = cfgWith(() => { throw new Error("connection reset"); });
    const unconfirmed = await firstAckKit(lost, args);
    expect(unconfirmed.text).toContain("do not resubmit");
    expect(unconfirmed.data).toMatchObject({ status: "unconfirmed", request_id: expect.stringMatching(/^mcp-/), debited: null });
    expect(lost.calls).toEqual([POST]);
    const f = kitFixture(ID);
    const badPoll = cfgWith((path) => path === "/api/v1/kit"
      ? { status: 202, body: { ...f.accepted, poll: "https://other.example.invalid/leak" } }
      : { status: 500, body: {} });
    const out = await firstAckKit(badPoll, args);
    expect(out.text).toContain(`check GET ${POLL}`);
    expect(badPoll.calls).toEqual([POST, `GET ${POLL}`]);
  });

  it("reports a polling deadline without a second POST", async () => {
    const f = kitFixture(ID);
    const cfg = cfgWith((path) => path === "/api/v1/kit" ? { status: 202, body: f.accepted } : { status: 200, body: f.running });
    const out = await firstAckKit({ ...cfg, pollTimeoutMs: 0 }, args);
    expect(out.data).toMatchObject({ status: "pending", job_id: ID, poll: POLL });
    expect(cfg.calls).toEqual([POST]);
  });

  it("does not infer a reversal from the absence of a proven result", async () => {
    const f = kitFixture(ID, "flip-strap");
    const cfg = cfgWith((path) => path === "/api/v1/kit"
      ? { status: 202, body: f.accepted }
      : { status: 200, body: { job: { ...f.terminal.job, status: "error", verdict: null, result: null } } });
    const out = await firstAckKit(cfg, args);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Billing unconfirmed");
    expect(out.data).toMatchObject({ proven: false, billing: { reversed: null } });
  });
});

describe("firstack_kit idempotency", () => {
  it("sends an Idempotency-Key, and a resubmission with the returned request_id reuses it", async () => {
    const keys: (string | null)[] = [];
    const bodies: unknown[] = [];
    const lost = cfgWith((_path, init) => {
      keys.push(new Headers(init.headers).get("idempotency-key"));
      bodies.push(JSON.parse(String(init.body)));
      throw new Error("connection reset");
    });
    const first = await firstAckKit(lost, args);
    const requestId = String(first.data?.request_id);
    expect(first.text).toContain(requestId);
    await firstAckKit(lost, { ...args, request_id: requestId });
    expect(keys).toEqual([requestId, requestId]);
    expect(bodies).toEqual([args, args]); // the key travels in the header only
    const fresh = await firstAckKit(lost, args);
    expect(fresh.data?.request_id).not.toBe(requestId); // a new call is a new run
  });
});

describe("firstack_balance", () => {
  it("waits through a partial top-up and exposes ledger reversal links without posting", async () => {
    const values = [0, 10, 200];
    const reversal = { id: "led_reverse", item_id: ID, kind: "reverse", amount: 100, reversal_of: "led_debit", cause: "No ACK" };
    const cfg = cfgWith((path) => path === "/api/v1/balance"
      ? { status: 200, body: { balance: values.shift(), unit: "credits" } }
      : { status: 200, body: { entries: [reversal] } });
    const out = await firstAckBalance(cfg, { wait_seconds: 1, minimum_balance: 100 });
    expect(out.data).toMatchObject({ minimum_met: true, balance: 200, entries: [reversal] });
    expect(cfg.calls).toEqual([...Array(3).fill("GET /api/v1/balance"), "GET /api/v1/ledger"]);
  });

  it("reports a below-target check without waiting when wait_seconds is omitted", async () => {
    const cfg = cfgWith((path) => path === "/api/v1/balance" ? { status: 200, body: { balance: 0 } } : { status: 200, body: { entries: [] } });
    const out = await firstAckBalance(cfg, { minimum_balance: 100 });
    expect(out.data).toMatchObject({ minimum_met: false, balance: 0 });
    expect(cfg.calls).toEqual(["GET /api/v1/balance", "GET /api/v1/ledger"]);
  });
});
