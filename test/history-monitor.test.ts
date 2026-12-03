import { createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as database from "@/lib/db";
import { createKitMonitors, listWatchEvents, listWatches } from "@/lib/history/monitors";
import { POST } from "@/app/api/keenable/monitor/route";

const API = "https://api.keenable.ai/v1/monitors";
const PAGE = "https://www.ti.com/lit/ds/symlink/tmp105.pdf";
const ENDPOINT = "https://parts.example.org/api/keenable/monitor";
const API_KEY = "fake-keenable-api-key";
const NOW = 1_800_000_000_000;
const KEY = Buffer.alloc(32, 0x7e);
const SECRET = `whsec_${KEY.toString("base64")}`;
const PRIVATE_CONTENT = "provider page content that must not be stored";

function eventBody({ id = "evt_1", type = "monitor.page.changed", monitorId = "mon_1", runId = "run_1" } = {}) {
  return JSON.stringify({
    id, type, data: {
      monitor_id: monitorId,
      run: { id: runId, summary: PRIVATE_CONTENT, items: [PRIVATE_CONTENT] },
      page: { text: `${PRIVATE_CONTENT} café` },
    },
  }, null, 2);
}

function signedHeaders(body: string, { id = "evt_1", timestamp = NOW / 1000, key = KEY } = {}): Headers {
  const digest = createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
  return new Headers({
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v2,ignored v1,${Buffer.alloc(32).toString("base64")} v1,${digest}`,
  });
}

let db: database.Db;
const request = vi.fn<typeof fetch>();
const resolveAddresses = vi.fn<(hostname: string) => Promise<readonly string[]>>();

function monitors(appBaseUrl = "https://parts.example.org/nested") {
  return createKitMonitors({ db, fetch: request, now: () => NOW, apiKey: API_KEY, resolveAddresses, appBaseUrl });
}

beforeEach(() => {
  db = database.openDb(":memory:");
  request.mockReset();
  resolveAddresses.mockReset();
  resolveAddresses.mockResolvedValue(["23.54.41.2", "2606:4700::1111"]);
});

afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

it("registers the daily page watch and does not expose the webhook signing secret", async () => {
  request.mockResolvedValueOnce(Response.json({ id: "mon_1", webhook: { secret: SECRET } }));
  const service = monitors();
  const watch = await service.watchKit("kit_1", `${PAGE}#section`);
  expect(resolveAddresses).toHaveBeenCalledWith("www.ti.com");
  expect(request).toHaveBeenCalledExactlyOnceWith(API, expect.objectContaining({
    method: "POST",
    headers: { "X-API-Key": API_KEY, "Content-Type": "application/json" },
    redirect: "error",
  }));
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toStrictEqual({
    type: "page",
    page: { url: PAGE, watch_for: "datasheet revision, product status or specification changes", sensitivity: "meaningful" },
    schedule: { type: "interval", value: "1d" },
    webhook: { url: ENDPOINT, events: ["monitor.page.changed"] },
  });
  expect(watch).toStrictEqual({ id: "mon_1", kitId: "kit_1", url: PAGE, delivery: "webhook", createdAt: new Date(NOW).toISOString() });
  vi.spyOn(database, "getDb").mockReturnValue(db);
  expect(listWatches()).toStrictEqual([watch]);
  expect(db.prepare("SELECT signing_secret FROM history_watches").pluck().get()).toBe(SECRET);
});

it.each([
  "http://www.ti.com/spec", "https://user:pass@www.ti.com/spec", "https://www.ti.com:8443/spec",
  "https://localhost/spec", "https://parts.local/spec", "https://192.168.0.1/spec", "https://[::1]/spec",
])("rejects unsafe URLs before resolution or submission: %s", async (url) => {
  await expect(monitors().watchKit("kit_1", url)).rejects.toThrow("public HTTPS page");
  expect(resolveAddresses).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it.each(["127.0.0.1", "169.254.1.1", "100.64.1.1", "::ffff:10.0.0.1", "fc00::1"])(
  "rejects a name if any resolved address is non-public: %s", async (badAddress) => {
    resolveAddresses.mockResolvedValueOnce(["23.54.41.2", badAddress]);
    await expect(monitors().watchKit("kit_1", PAGE)).rejects.toThrow("public HTTPS page");
    expect(request).not.toHaveBeenCalled();
  },
);

it("fails closed on unresolved DNS and discards private provider errors", async () => {
  resolveAddresses.mockRejectedValueOnce(new Error(PRIVATE_CONTENT));
  const service = monitors();
  await expect(service.watchKit("kit_1", PAGE)).rejects.toThrow(/^Monitor URL must be a public HTTPS page$/);
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValueOnce(Response.json({ secret: SECRET, apiKey: API_KEY }, { status: 500 }));
  await expect(service.watchKit("kit_1", PAGE)).rejects.toThrow(/^Keenable monitor request failed \(HTTP 500\)$/);
  expect(request).toHaveBeenCalledTimes(1);
  expect(service.listWatches()).toEqual([]);
});

it("does not record a webhook watch if Keenable fails to return a usable secret", async () => {
  request.mockResolvedValueOnce(Response.json({ id: "mon_1", webhook: { secret: "not-a-signing-key" } }));
  const service = monitors();
  await expect(service.watchKit("kit_1", PAGE)).rejects.toThrow(/^Invalid Keenable monitor response$/);
  expect(service.listWatches()).toEqual([]);
});

it("polls only non-webhook watches and stores notified, non-baseline runs just once", async () => {
  request.mockResolvedValueOnce(Response.json({ id: "mon_poll" }));
  request.mockResolvedValueOnce(Response.json({ id: "mon_webhook", webhook: { secret: SECRET } }));
  const polling = monitors("");
  expect((await polling.watchKit("kit_1", PAGE)).delivery).toBe("poll");
  expect(JSON.parse(String(request.mock.calls[0][1]?.body))).not.toHaveProperty("webhook");
  await monitors().watchKit("kit_2", PAGE);

  const runs = [
    { id: "run_baseline", changes: { notified: true, baseline: true } },
    { id: "run_quiet", changes: { notified: false } },
    { id: "run_changed", changes: { notified: true, baseline: false, summary: PRIVATE_CONTENT }, page: { text: PRIVATE_CONTENT } },
  ];
  request.mockImplementation(async (url) => String(url).includes("?cursor=")
    ? Response.json({ data: runs, has_more: false, next_cursor: null })
    : Response.json({ data: [], has_more: true, next_cursor: "older" }));
  const event = { watchId: "mon_poll", runId: "run_changed", source: "poll", recordedAt: new Date(NOW).toISOString() };
  expect(await polling.pollWatches()).toStrictEqual([event]);
  expect(await polling.pollWatches()).toStrictEqual([]);
  expect(request.mock.calls.slice(2).map(([url, opts]) => [url, opts?.method, opts?.headers])).toStrictEqual([
    [`${API}/mon_poll/runs`, "GET", { "X-API-Key": API_KEY }],
    [`${API}/mon_poll/runs?cursor=older`, "GET", { "X-API-Key": API_KEY }],
    [`${API}/mon_poll/runs`, "GET", { "X-API-Key": API_KEY }],
    [`${API}/mon_poll/runs?cursor=older`, "GET", { "X-API-Key": API_KEY }],
  ]);
  expect(polling.listWatchEvents()).toStrictEqual([event]);
  expect(db.prepare("SELECT * FROM history_watch_events").all()).toStrictEqual([{
    watch_id: "mon_poll", run_id: "run_changed", source: "poll", webhook_event_id: null, recorded_at: event.recordedAt,
  }]);
});

describe("webhook", () => {
  beforeEach(async () => {
    request.mockResolvedValueOnce(Response.json({ id: "mon_1", webhook: { secret: SECRET } }));
    await monitors().watchKit("kit_1", PAGE);
    vi.spyOn(database, "getDb").mockReturnValue(db);
    vi.spyOn(Date, "now").mockReturnValue(NOW);
  });

  const post = (body: string, headers = signedHeaders(body)) => POST(new Request(ENDPOINT, { method: "POST", body, headers }));

  it("verifies original bytes and acknowledges replay without storing provider page data", async () => {
    const body = eventBody();
    const response = await post(body);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("");
    expect((await post(body)).status).toBe(200);
    expect((await post(eventBody({ id: "evt_2" }), signedHeaders(eventBody({ id: "evt_2" }), { id: "evt_2" }))).status).toBe(200);
    expect((await post(eventBody({ runId: "run_2" }))).status).toBe(200);
    expect(listWatchEvents()).toStrictEqual([
      { watchId: "mon_1", runId: "run_1", source: "webhook", recordedAt: new Date(NOW).toISOString() },
    ]);
    expect(db.prepare("SELECT * FROM history_watch_events").all()).toStrictEqual([{
      watch_id: "mon_1", run_id: "run_1", webhook_event_id: "evt_1", source: "webhook", recorded_at: new Date(NOW).toISOString(),
    }]);
  });

  it("rejects unsigned, stale, future, tampered, and wrongly signed requests", async () => {
    const body = eventBody();
    expect((await post(body, new Headers())).status).toBe(401);
    expect((await post(body, signedHeaders(body, { timestamp: NOW / 1000 - 301 }))).status).toBe(401);
    expect((await post(body, signedHeaders(body, { timestamp: NOW / 1000 + 301 }))).status).toBe(401);
    expect((await post(`${body}\n`, signedHeaders(body))).status).toBe(401);
    expect((await post(body, signedHeaders(body, { key: Buffer.alloc(32, 0x5a) }))).status).toBe(401);
    expect(listWatchEvents()).toEqual([]);
  });

  it("requires matching event ID, event type, and registered webhook monitor", async () => {
    const invalidId = eventBody({ id: "evt_other" });
    expect((await post(invalidId)).status).toBe(400);
    expect((await post(eventBody({ type: "monitor.search.changed" }))).status).toBe(400);
    expect((await post(eventBody({ monitorId: "mon_unknown" }))).status).toBe(401);
    request.mockResolvedValueOnce(Response.json({ id: "mon_poll" }));
    await monitors("").watchKit("kit_2", PAGE);
    expect((await post(eventBody({ monitorId: "mon_poll" }))).status).toBe(401);
    expect(listWatchEvents()).toEqual([]);
  });

  it("rejects a body over the route limit", async () => {
    expect((await post(" ".repeat(1024 * 1024 + 1))).status).toBe(413);
    expect(listWatchEvents()).toEqual([]);
  });
});
