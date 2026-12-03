import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as balanceRoute } from "@/app/api/v1/balance/route";
import { GET, POST } from "@/app/api/v1/events/route";
import { customerFrom, observeApi } from "@/lib/api";
import { EVENT_LIMITS, noteApiCheck, trackApiItem, type ApiEvent } from "@/lib/api-events";
import type { Db } from "@/lib/db";
import { charge, ensureCustomer, grant, refund, type Customer } from "@/lib/ledger";
import { BASE, fakeCreem } from "./fake-creem";

const origin = "http://localhost";
const url = `${origin}/api/v1/events`;
const globals = globalThis as typeof globalThis & { partsDeskDb?: Db; partsDeskPacks?: unknown };
const active = new Set<AbortController>();
let a: Customer, b: Customer;

beforeEach(async () => {
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  a = await ensureCustomer("feed-a@example.invalid");
  b = await ensureCustomer("feed-b@example.invalid");
  vi.stubEnv("KIT_DEMO_API_KEY", a.api_key);
  vi.stubEnv("KIT_DEMO_MODE", "0");
});
afterEach(() => {
  for (const ctrl of active) ctrl.abort();
  active.clear();
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const auth = (customer: Customer) => ({ "x-api-key": customer.api_key });
const balance = (customer: Customer) => balanceRoute(new Request(`${origin}/api/v1/balance`, { headers: auth(customer) }));
const marker = (customer: Customer, data: unknown) => POST(new Request(url, { method: "POST", headers: auth(customer), body: JSON.stringify(data) }));
async function open(customer: Customer, after?: string) {
  const ctrl = new AbortController(); active.add(ctrl);
  const result = await GET(new Request(url, { signal: ctrl.signal, headers: { ...auth(customer), ...(after && { "Last-Event-ID": after }) } }));
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toContain("text/event-stream");
  expect(result.headers.get("cache-control")).toContain("no-store");
  const reader = result.body!.getReader(), decode = new TextDecoder();
  expect(decode.decode((await reader.read()).value)).toBe(": connected\n\n");
  return { ctrl, reader, async next(): Promise<ApiEvent> {
    const frame = decode.decode((await reader.read()).value);
    expect(frame).toMatch(/^id: [^\n]+\nevent: api\ndata: [^\n]+\n\n$/);
    const event = JSON.parse(frame.split("\n")[2].slice(6)) as ApiEvent;
    expect(frame.split("\n")[0].slice(4)).toBe(event.id);
    return event;
  } };
}

describe("private v1 event streams", () => {
  it("rejects query credentials unless demo mode and this exact configured key match", async () => {
    const get = (key: string) => GET(new Request(`${url}?key=${encodeURIComponent(key)}`));
    expect((await GET(new Request(url))).status).toBe(401);
    expect((await get(a.api_key)).status).toBe(401);
    expect((await marker(a, { source: "live agent" })).status).toBe(403);
    vi.stubEnv("KIT_DEMO_MODE", "1");
    expect((await get(b.api_key)).status).toBe(401);
    expect((await marker(b, { source: "live agent" })).status).toBe(403);
    const reply = await get(a.api_key);
    expect(reply.status).toBe(200);
    await reply.body!.cancel();
    expect((await GET(new Request(`${url}?key=${a.api_key}`, { headers: { "x-api-key": "bad" } }))).status).toBe(401);
    expect((await marker(a, { source: "live agent", cue: "test-funded" })).status).toBe(400);
    expect((await marker(a, { cue: "arbitrary text" })).status).toBe(400);
  });

  it("isolates replay and live updates by key; does not echo credentials or record subscriptions", async () => {
    vi.stubEnv("KIT_DEMO_MODE", "1");
    await grant(a.id, 200, "feed-test-credit");
    expect((await marker(a, { source: "live agent" })).status).toBe(204);
    const forA = await open(a), forB = await open(b);
    expect(await forA.next()).toMatchObject({ route: "POST /api/v1/events", status: 204, display: { source: "live agent" } });
    const [ra, rb] = await Promise.all([balance(a), balance(b)]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
    const [ea, eb] = await Promise.all([forA.next(), forB.next()]);
    expect(ea).toMatchObject({ route: "GET /api/v1/balance", status: 200, display: { balance: 200 }, creditsCharged: 0, creditsReversed: 0 });
    expect(eb).toMatchObject({ route: "GET /api/v1/balance", display: { balance: 0 } });
    for (const privateValue of [a.api_key, b.api_key, a.id, b.id, a.email]) expect(JSON.stringify([ea, eb])).not.toContain(privateValue);
    const resumed = await open(a, ea.id);
    await marker(a, { cue: "test-funded" });
    expect(await resumed.next()).toMatchObject({ display: { cue: "test-funded" } });
    resumed.ctrl.abort();
    expect((await resumed.reader.read()).done).toBe(true);
  });

  it("bounds history and concurrent streams and releases closed slots", async () => {
    vi.stubEnv("KIT_DEMO_MODE", "1");
    await balance(a);
    for (let i = 0; i < EVENT_LIMITS.eventsPerKey; i++) await marker(a, { source: "scripted agent" });
    const first = await open(a);
    expect(await first.next()).toMatchObject({ route: "POST /api/v1/events", display: { source: "scripted agent" } });
    for (let i = 1; i < EVENT_LIMITS.streamsPerKey; i++) await open(a);
    expect((await GET(new Request(url, { headers: auth(a) }))).status).toBe(429);
    first.ctrl.abort();
    await open(a);
  });

  it("emits the check's exact new debit and reversal, never its raw body or trace payload", async () => {
    await grant(a.id, 200, "feed-charge-credit");
    const tracker = observeApi("POST /api/v1/check", async () => {
      expect(customerFrom(new Request(`${origin}/api/v1/check`, { headers: auth(a) }))?.id).toBe(a.id);
      const id = "chk_0123456789abcdef";
      trackApiItem(id, true);
      await charge(a.id, id, 20, { kind: "check", input: { note: "never publish me" } });
      await refund(id);
      const raw = { phase: "loop", direction: "W", address: 0x48, ack: false, bytes: "cafe" };
      noteApiCheck("no_contact", id, [raw]);
      return Response.json({ never_publish: a.api_key });
    });
    expect((await tracker).status).toBe(200);
    const feed = await open(a);
    const e = await feed.next();
    expect(e).toMatchObject({ route: "POST /api/v1/check", checkId: "chk_0123456789abcdef", creditsCharged: 20, creditsReversed: 20 });
    expect(e.display?.trace).toEqual([{ phase: "loop", direction: "W", address: 0x48, ack: false }]);
    expect(JSON.stringify(e)).not.toContain(a.api_key);
  });
});
