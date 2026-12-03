import { describe, expect, it, vi } from "vitest";
import { alternativesFor, compareParts } from "@/lib/library/interchange";
import type { Part, PartFact } from "@/lib/library/types";
import type { PartStatus } from "@/lib/status/types";

// Synthetic parts: invented part numbers and values, shaped like the library's read model.
const fact = (key: string, value: string, agreed: PartFact["agreed"] = "votes"): PartFact => ({
  key, group: "bus", label: key, value, unit: null, agreed, agreed_detail: "", correctable: false,
  source: { url: "https://example.com/ds.pdf", page: null, section: null, revision: "A", fetched_at: null },
});

function part(mpn: string, over: { measures?: string[]; addresses?: string[]; facts?: Record<string, string> } = {}): Part {
  const base: Record<string, string> = {
    protocol: "I2C", "supply:min": "1.8", "supply:max": "5.5", "circuit:package": "SOT-563",
    "pin:1": "SCL", "pin:2": "GND", "pin:3": "ALERT", "pin:4": "ADD0", "pin:5": "V+", "pin:6": "SDA",
    "reg:0x00": "TEMP", "reg:0x01": "CONFIG",
    ...over.facts,
  };
  return {
    mpn, maker: "Example", category: "temperature", measures: over.measures ?? ["temperature"],
    addresses: over.addresses ?? ["0x48", "0x49"], status: "proven",
    facts: Object.entries(base).filter(([, v]) => v !== "").map(([k, v]) => fact(k, v)),
  } as unknown as Part;
}

describe("compareParts", () => {
  it("calls a part with the same facts a drop-in", () => {
    const result = compareParts(part("XT100"), part("XT200"));
    expect(result?.level).toBe("drop-in");
    expect(result?.checks.every((check) => check.result === "match")).toBe(true);
  });

  it("same footprint and address but other registers needs firmware changes", () => {
    const other = part("XT300", { facts: { "reg:0x00": "", "reg:0x01": "", "reg:0x05": "RESULT" } });
    const result = compareParts(part("XT100"), other);
    expect(result?.level).toBe("footprint");
    expect(result?.checks.find((check) => check.name === "firmware")?.result).toBe("differs");
  });

  it("another package is a functional alternative only", () => {
    const result = compareParts(part("XT100"), part("XT400", { facts: { "circuit:package": "WSON-6" } }));
    expect(result?.level).toBe("functional");
  });

  it("no shared measurement, another category or another bus is not an alternative", () => {
    expect(compareParts(part("XT100"), part("HM100", { measures: ["humidity"] }))).toBeNull();
    const imu = { ...part("IM100", { measures: ["acceleration", "temperature"] }), category: "motion" } as Part;
    expect(compareParts(part("XT100"), imu)).toBeNull();
    expect(compareParts(part("XT100"), part("XS100", { facts: { protocol: "SPI" } }))).toBeNull();
  });

  it("never calls a drop-in on missing facts", () => {
    const sparse = part("XT500", { addresses: [], facts: { "pin:1": "", "pin:2": "", "pin:3": "", "pin:4": "", "pin:5": "", "pin:6": "" } });
    const result = compareParts(part("XT100"), sparse);
    expect(result?.level).toBe("functional");
    expect(result?.checks.find((check) => check.name === "pins")?.result).toBe("unknown");
  });

  it("ignores disputed facts", () => {
    const disputed = part("XT600");
    disputed.facts = disputed.facts.map((f) => (f.key === "circuit:package" ? { ...f, agreed: "disputed" as const } : f));
    expect(compareParts(part("XT100"), disputed)?.checks.find((check) => check.name === "package")?.result).toBe("unknown");
  });
});

describe("alternativesFor", () => {
  const parts = [part("XT100"), part("XT200"), part("XT400", { facts: { "circuit:package": "WSON-6" } }), part("HM100", { measures: ["humidity"] })];

  it("lists alternatives best fit first, without itself, and without data reads unless asked", async () => {
    const found = await alternativesFor(parts[0], { parts });
    expect(found.map((a) => [a.mpn, a.level])).toEqual([["XT200", "drop-in"], ["XT400", "functional"]]);
    expect(found[0].offers).toBeUndefined();
    expect(found[0].basis).toMatch(/not run/);
  });

  it("adds where each is sold, with source links and no provider cost, and survives a failed lookup", async () => {
    const status = vi.fn(async (mpn: string): Promise<PartStatus> => {
      if (mpn === "XT400") throw new Error("lookup timed out");
      return {
        mpn, manufacturer: null, lifecycle: { value: "active", sources: [] }, verdict: "ok", headline: "", reasons: [],
        price: { usd_qty1: 1.5, usd_qty100: 0.9, sources: [{ source: "digikey", url: "https://www.digikey.com/x", fetched_at: "2026-12-03T12:00:00Z", via: "live", age_hours: 0, as_of: null, usd_qty1: 1.5, usd_qty100: 0.9, stock: 1200 }] },
        stock: { total: 1200, by_source: [] }, checked_at: "2026-12-03T12:00:00Z", keenable_cost_usd: 0.01, latency_ms: 10,
      };
    });
    const found = await alternativesFor(parts[0], { parts, status, limit: 5 });
    expect(found[0].offers).toEqual({ lifecycle: "active", verdict: "ok", sources: [{ source: "digikey", url: "https://www.digikey.com/x", usd_qty1: 1.5, usd_qty100: 0.9, stock: 1200, fetched_at: "2026-12-03T12:00:00Z" }] });
    expect(JSON.stringify(found)).not.toMatch(/keenable|cost_usd|latency/);
    expect(found[1].offers).toEqual({ error: "lookup timed out" });
    expect(status).toHaveBeenCalledTimes(2);
  });

  it("looks up offers for at most `limit` alternatives", async () => {
    const status = vi.fn(async () => { throw new Error("not called past the limit"); });
    await alternativesFor(parts[0], { parts, status, limit: 1 });
    expect(status).toHaveBeenCalledTimes(1);
  });
});
