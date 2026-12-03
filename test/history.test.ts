import { afterEach, describe, expect, it, vi } from "vitest";
import { openDb } from "../src/lib/db";
import { getHistory, measureHistory, sampleVersions, summarize } from "../src/lib/history";
import { extractCapture } from "../src/lib/history/extract";
import { makerUrl } from "../src/lib/history/makers";

const date = (year: number) => `${year}-01-01T00:00:00Z`;
const json = (body: unknown) => Response.json(body);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("maker history", () => {
  it("rejects distributors, impersonators, and neighboring parts", () => {
    for (const url of ["https://digikey.com/product/TMP117", "https://ti.com.example.org/product/TMP117", "https://ti.com/product/TMP117-Q1", "https://ti.com/product/TMP117/datasheet"]) {
      expect(makerUrl(url, "TMP117")).toBeNull();
    }
    expect(makerUrl("http://ti.com/product/tmp117?campaign=1", "TMP117")).toBe("https://www.ti.com/product/TMP117");
  });

  it("samples across time rather than clustering in a recent burst", () => {
    const versions = [date(2019), date(2021), date(2024), "2026-01-01", "2026-03-01", "2026-07-01"];
    expect(sampleVersions(versions)).toEqual([date(2019), date(2021), date(2024), "2026-07-01"]);
  });

  it("extracts explicit statements only and does not infer a transition from absent text", () => {
    const active = extractCapture("TMP117", date(2019), "TMP117", "TMP117 (ACTIVE)\nDatasheet Rev. A\nThe active supply current is 5 μA.");
    const missing = extractCapture("TMP117", date(2020), "TMP117", "An active load; TMP117-Q1 (OBSOLETE).\nSite updated May 2, 2025.");
    const retired = extractCapture("TMP117", date(2021), "TMP117", "TMP117 is not recommended for new designs\nDatasheet Rev B");
    expect(active).toMatchObject({ lifecycle: "Active", datasheet_rev: "REV A", evidence: "TMP117 (ACTIVE)" });
    expect(missing).toMatchObject({ lifecycle: "not stated", datasheet_rev: null, evidence: null });
    expect(retired).toMatchObject({ lifecycle: "Not recommended for new designs", datasheet_rev: "REV B" });
    expect(summarize([active, missing]).changed).toBe(false);
    expect(summarize([active, missing, retired])).toMatchObject({ changed: true, summary: expect.stringContaining("Active on 2019-01-01, Not recommended for new designs on 2021-01-01") });
    expect(summarize([active, { ...retired, lifecycle: "Active" }]).changed).toBe(true);
    expect(extractCapture("MPU-6050", date(2021), "MPU-6050", "recommended replacement for the EOL MPU-6050.").lifecycle).toBe("Obsolete");
  });

  it("searches the maker domain, archives only four dates and reuses a SQLite cache", async () => {
    vi.stubEnv("KEENABLE_API_KEY", "unit-test-key");
    const provider = vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (url.endsWith("/search")) {
        expect(body).toMatchObject({ include_domains: ["ti.com"], disable_cards: true });
        return json({ results: [{ url: "https://digikey.com/product/TMP118" }, { url: "https://ti.com/product/TMP118" }], usage: { total: { currency: "usd", amount: 0.001 } } });
      }
      if (url.endsWith("/versions")) {
        expect(body).toMatchObject({ collapse: "month", url: "https://www.ti.com/product/TMP118" });
        return json({ versions: [2025, 2024, 2023, 2022, 2021, 2020].map((year) => ({ acquired_at: date(year) })) });
      }
      return json({ results: [{ status: "ok", acquired_at: body.as_of, content: "TMP118 (ACTIVE)" }] });
    });
    vi.stubGlobal("fetch", provider);
    const db = openDb(":memory:");
    try {
      const options = { manufacturer: "Texas Instruments" };
      const first = await getHistory(" tmp118 ", options, db);
      expect(first.captures.map((entry) => entry.acquired_at)).toEqual([date(2020), date(2022), date(2023), date(2025)]);
      expect(first.cost_usd).toBe(0.017);
      expect(first.changed).toBe(false);
      expect(await getHistory("TMP118", options, db)).toEqual(first);
      expect(provider).toHaveBeenCalledTimes(6);
    } finally { db.close(); }
  });

  it("does not report a neighboring capture as the requested date", async () => {
    vi.stubEnv("KEENABLE_API_KEY", "unit-test-key");
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/versions")
      ? json({ versions: [{ acquired_at: date(2022) }] })
      : json({ results: [{ status: "ok", acquired_at: date(2021), content: "TMP117 (ACTIVE)" }] })));
    const result = await measureHistory("TMP117");
    expect(result.history.captures).toEqual([]);
    expect(result.unread).toEqual([date(2022)]);
    expect(result.monthly_count).toBe(1);
  });
});
