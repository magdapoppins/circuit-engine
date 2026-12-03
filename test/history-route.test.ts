import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/v1/history/route";
import * as dbModule from "@/lib/db";

const path = "http://localhost/api/v1/history";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("returns kit history without source excerpts, a debit, or a repeated provider request", async () => {
  const db = dbModule.openDb(":memory:");
  try {
    vi.spyOn(dbModule, "getDb").mockReturnValue(db);
    db.prepare("INSERT INTO customers (id, api_key) VALUES (?, ?)").run("cus_test", "unit-customer-key");
    const request = (query: string) => new Request(`${path}${query}`, { headers: { "x-api-key": "unit-customer-key" } });
    vi.stubEnv("KEENABLE_API_KEY", "unit-provider-key");
    const acquired_at = "2025-01-02T03:04:05Z";
    const fetcher = vi.fn(async (url: string) => Response.json(url.endsWith("/versions")
      ? { versions: [{ acquired_at }] }
      : { results: [{ status: "ok", acquired_at, content: "TMP117 (ACTIVE)" }] }));
    vi.stubGlobal("fetch", fetcher);

    const outRoot = mkdtempSync(join(tmpdir(), "history-route-"));
    vi.stubEnv("KIT_OUT_ROOT", outRoot);
    expect((await GET(new Request(`${path}?mpn=TMP117`))).status).toBe(401);
    // No stored kit for the part: no history, and no provider request.
    expect((await GET(request("?mpn=TMP117"))).status).toBe(404);
    expect(fetcher).not.toHaveBeenCalled();
    mkdirSync(join(outRoot, "kit", "TMP117"), { recursive: true });
    writeFileSync(join(outRoot, "kit", "TMP117", "base.json"), "{}");
    expect((await GET(request(""))).status).toBe(400);
    const response = await GET(request("?mpn=TMP117"));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toStrictEqual({
      mpn: "TMP117", product_url: "https://www.ti.com/product/TMP117",
      captures: [{ acquired_at, lifecycle: "Active", datasheet_rev: null, evidence: null }],
      changed: false, summary: "Active on 2025-01-02",
    });
    expect((await GET(request("?mpn=tmp117"))).status).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(db.prepare("SELECT count(*) FROM ledger").pluck().get()).toBe(0);
  } finally { db.close(); }
});
