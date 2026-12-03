import { describe, expect, it, vi } from "vitest";
import { openDb } from "@/lib/db";
import type { LifecycleClaim, Offer } from "@/lib/status/types";
import { decide, type Evidence } from "@/lib/status/verdict";

const at = { url: "https://example.com", fetched_at: "2026-12-03T09:00:00Z", as_of: "2026-12-03T09:00:00Z", via: "live" as const, age_hours: 0 };
const claim = (source: LifecycleClaim["source"], value: LifecycleClaim["value"], extra: Partial<LifecycleClaim> = {}): LifecycleClaim => ({ ...at, source, value, term: value, ...extra });
const offer = (source: Offer["source"], stock: number, extra: Partial<Offer> = {}): Offer => ({ ...at, source, stock, usd_qty1: 2, usd_qty100: 1, ...extra });
const evidence = (claims: LifecycleClaim[], offers: Offer[], extra: Partial<Evidence> = {}): Evidence => ({ mpn: "X1234", manufacturer: "Maker", ambiguous: [], claims, offers, notes: [], ...extra });
const run = (...args: Parameters<typeof evidence>) => decide(evidence(...args));

describe("verdict rules", () => {
  it("is ok with the manufacturer or two distributors saying active, and stock", () => {
    expect(run([claim("manufacturer", "active")], [offer("lcsc", 5)]).verdict).toBe("ok");
    expect(run([claim("digikey", "active"), claim("future", "active")], [offer("digikey", 5)]).verdict).toBe("ok");
  });

  it("is not ok on one distributor's word, or two entries of the same seller", () => {
    expect(run([claim("digikey", "active")], [offer("digikey", 5), offer("tme", 2)])).toMatchObject({ verdict: "unknown", lifecycle: { value: "unknown" } });
    expect(run([claim("digikey", "obsolete"), claim("digikey", "obsolete", { url: "https://example.com/pcn" })], []).verdict).toBe("unknown");
  });

  it("reports a single distributor's warning as one source says", () => {
    const status = run([claim("digikey", "obsolete")], [offer("lcsc", 9)]);
    expect(status.verdict).toBe("unknown");
    expect(status.reasons.join(" ")).toContain("one source says obsolete: digikey");
  });

  it("takes the manufacturer's warning over a distributor's active", () => {
    const status = run([claim("manufacturer", "nrnd"), claim("digikey", "active")], [offer("digikey", 7000)]);
    expect(status).toMatchObject({ verdict: "risk", lifecycle: { value: "nrnd" } });
  });

  it("takes two distributors' warnings, at the level both support", () => {
    expect(run([claim("digikey", "obsolete"), claim("future", "nrnd")], [])).toMatchObject({ verdict: "risk", lifecycle: { value: "nrnd" } });
  });

  it("never says ok while any source warns", () => {
    expect(run([claim("manufacturer", "active"), claim("future", "obsolete")], [offer("lcsc", 5)]).verdict).toBe("unknown");
    expect(run([claim("manufacturer", "active"), claim("future", "obsolete"), claim("digikey", "obsolete")], [offer("lcsc", 5)]).lifecycle.value).toBe("unknown");
  });

  it("does not accept an old or undated active, but keeps an old warning", () => {
    const old = { via: "index" as const, age_hours: 24 * 400 };
    expect(run([claim("manufacturer", "active", old)], [offer("lcsc", 5)]).lifecycle.value).toBe("unknown");
    expect(run([claim("manufacturer", "obsolete", { via: "index", age_hours: null, as_of: null })], []).verdict).toBe("risk");
  });

  it("does not use stale stock, and needs two zeros to call it a risk", () => {
    const makerOk = [claim("manufacturer", "active")];
    expect(run(makerOk, [offer("future", 100, { via: "index", age_hours: 900 })])).toMatchObject({ verdict: "unknown", stock: { total: null } });
    expect(run(makerOk, [offer("lcsc", 0)]).verdict).toBe("unknown");
    expect(run(makerOk, [offer("lcsc", 0), offer("digikey", 0)]).verdict).toBe("risk");
  });

  it("abstains on a number several makers use", () => {
    const status = run([claim("manufacturer", "active")], [offer("lcsc", 5)], { manufacturer: null, ambiguous: ["UMW", "Nexperia"] });
    expect(status).toMatchObject({ verdict: "unknown", stock: { total: null }, price: { usd_qty1: null } });
  });

  it("keeps headlines to ten words", () => {
    const cases = [run([claim("manufacturer", "nrnd")], []), run([], []), run([claim("manufacturer", "active")], [offer("lcsc", 1234567)])];
    for (const status of cases) expect(status.headline.split(/\s+/).length).toBeLessThanOrEqual(10);
  });
});

describe("cache", () => {
  it("keeps one status per part for 15 minutes", async () => {
    vi.resetModules();
    (globalThis as unknown as { partsDeskDb?: unknown }).partsDeskDb = openDb(":memory:");
    const { TTL_MS, cacheKey, cached, remember } = await import("@/lib/status/cache");
    const status = { ...run([], []), checked_at: "now", keenable_cost_usd: 0.05, latency_ms: 10 };
    remember(cacheKey("MPU-6050", "TDK"), status, 1000);
    expect(cached(cacheKey("mpu6050", "InvenSense"), 1000 + TTL_MS - 1)?.mpn).toBe("X1234");
    expect(cached(cacheKey("mpu6050", "InvenSense"), 1000 + TTL_MS)).toBeNull();
    (globalThis as unknown as { partsDeskDb?: unknown }).partsDeskDb = undefined;
  });
});
