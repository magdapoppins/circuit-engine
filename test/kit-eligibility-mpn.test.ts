import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/v1/kit/route";
import { ensureCustomer, entries } from "@/lib/ledger";
import { eligiblePartNumber } from "@/lib/kit/eligibility";
import { BASE, fakeCreem } from "./fake-creem";

const globals = globalThis as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };

afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("kit part number eligibility", () => {
  it.each([undefined, "   ", "../TMP117", "temperature sensor", "X".repeat(61)])("rejects %s without a ledger entry", async (mpn) => {
    vi.stubGlobal("fetch", fakeCreem().fetchMock);
    vi.stubEnv("CREEM_API_KEY", "test-key");
    vi.stubEnv("CREEM_API_BASE", BASE);
    vi.stubEnv("DATABASE_PATH", ":memory:");
    const customer = await ensureCustomer("kit@fixture.example");
    const response = await POST(new Request("http://localhost/api/v1/kit", {
      method: "POST",
      headers: { "x-api-key": customer.api_key },
      body: JSON.stringify({ mpn }),
    }));
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({
      error: "not_eligible",
      reason: expect.any(String),
      what_would_make_it_eligible: expect.any(String),
    });
    expect(entries(customer.id)).toEqual([]);
  });

  it("rejects a known SPI-only bus without a ledger entry", async () => {
    vi.stubGlobal("fetch", fakeCreem().fetchMock);
    vi.stubEnv("CREEM_API_KEY", "test-key");
    vi.stubEnv("CREEM_API_BASE", BASE);
    vi.stubEnv("DATABASE_PATH", ":memory:");
    const root = mkdtempSync(join(tmpdir(), "kit-eligibility-"));
    try {
      vi.stubEnv("KIT_OUT_ROOT", root);
      const part = join(root, "kit", "ACM1234");
      mkdirSync(part, { recursive: true });
      writeFileSync(join(part, "base.json"), JSON.stringify({
        mpn: "ACM1234", spec: { bus: "SPI" }, circuit_facts: null, files: [],
      }));
      const customer = await ensureCustomer("kit@fixture.example");
      const response = await POST(new Request("http://localhost/api/v1/kit", {
        method: "POST",
        headers: { "x-api-key": customer.api_key },
        body: JSON.stringify({ mpn: "ACM1234" }),
      }));
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: "not_eligible", reason: expect.stringContaining("I2C") });
      expect(entries(customer.id)).toEqual([]);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });

  it("keeps the existing case, space and dash normalization", () => {
    expect(eligiblePartNumber(" icm‑42688–p ")).toBe("ICM-42688-P");
  });
});
