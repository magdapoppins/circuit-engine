import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST as postDriver } from "@/app/api/v1/driver/route";
import { GET as getItem } from "@/app/api/v1/items/[id]/route";
import { DRIVER_ITEM_CREDITS, readItem, runDriverJob } from "@/lib/driver/job";
import type { DriverRun, Evidence } from "@/lib/driver/run";
import * as ledger from "@/lib/ledger";
import { BASE, fakeCreem } from "./fake-creem";

const globals = globalThis as unknown as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };

beforeEach(() => {
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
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

const input = { mpn: "ACM1234", target: "esp32" };
const outcome = (proven: boolean): DriverRun => ({
  proven,
  evidence: {
    mpn: "ACM1234", proven, verdict: proven ? "proven against datasheet https://acme.example/d.pdf in simulation, 2026-12-03" : "not proven: only 0 worked example(s) agreed",
    reason: "r", compiled: true, facts: { agreed: 10, disputed: 1 }, worked_examples: proven ? 2 : 0,
  } as Evidence,
  spec: null,
  files: [{ path: "DeviceX.h", content: "#pragma once\n" }],
  compile_log: "SUCCESS",
  out_dir: "/tmp/x",
});

async function debitedItem() {
  const customer = await ledger.ensureCustomer(`c${Math.random()}@example.com`);
  await ledger.grant(customer.id, 50, "seed");
  const itemId = ledger.newId("itm");
  await ledger.charge(customer.id, itemId, DRIVER_ITEM_CREDITS, { kind: "driver", input, status: "pending" });
  return { customer, itemId };
}

describe("driver items", () => {
  it("a proven driver stays charged and carries its files", async () => {
    const { customer, itemId } = await debitedItem();
    expect(readItem(itemId, customer.id)).toMatchObject({ status: "pending", verdict: null, driver: null });
    await runDriverJob(itemId, input, async () => outcome(true));
    const item = readItem(itemId, customer.id)!;
    expect(item.status).toBe("done");
    expect(item.verdict).toMatchObject({ status: "ok", charged: true });
    expect(item.verdict).not.toHaveProperty("driver");
    expect(item.driver).toMatchObject({ target: "esp32", compiled: true, compile_log: "SUCCESS", files: [{ path: "DeviceX.h" }] });
    expect(await ledger.balance(customer.id)).toBe(50 - DRIVER_ITEM_CREDITS);
  });

  it("a driver that is not proven is handed over and refunded", async () => {
    const { customer, itemId } = await debitedItem();
    await runDriverJob(itemId, input, async () => outcome(false));
    const item = readItem(itemId, customer.id)!;
    expect(item.verdict).toMatchObject({ status: "unknown", charged: false });
    expect(item.driver?.compiled).toBe(true);
    expect(await ledger.balance(customer.id)).toBe(50);
    expect(ledger.entries(customer.id).map((e) => e.kind)).toContain("reverse");
  });

  it("a crashed run fails the item and refunds it", async () => {
    const { customer, itemId } = await debitedItem();
    await runDriverJob(itemId, input, async () => {
      throw new Error("pio missing");
    });
    expect(readItem(itemId, customer.id)).toMatchObject({ status: "failed", verdict: { charged: false } });
    expect(await ledger.balance(customer.id)).toBe(50);
  });

  it("routes: auth, validation, 402 and another customer's item", async () => {
    const post = (body: unknown, key?: string) => new Request("http://localhost/api/v1/driver", { method: "POST", headers: key ? { "x-api-key": key } : {}, body: JSON.stringify(body) });
    const poor = await ledger.ensureCustomer("poor@example.com");
    expect((await postDriver(post({ mpn: "X" }))).status).toBe(401);
    expect((await postDriver(post({}, poor.api_key))).status).toBe(400);
    expect((await postDriver(post({ mpn: "X", target: "stm32" }, poor.api_key))).status).toBe(400);
    expect((await postDriver(post({ mpn: "ACM1234" }, poor.api_key))).status).toBe(402);

    const { customer, itemId } = await debitedItem();
    const get = (id: string, key: string) => getItem(new Request(`http://localhost/api/v1/items/${id}`, { headers: { "x-api-key": key } }), { params: Promise.resolve({ id }) });
    expect((await get(itemId, customer.api_key)).status).toBe(200);
    expect((await get(itemId, poor.api_key)).status).toBe(404);
    expect((await get("itm_nope", customer.api_key)).status).toBe(404);
  });
});
