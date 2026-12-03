import { describe, expect, it } from "vitest";
import type { ReadingBlock } from "@/lib/reader/types";
import { addResult, parseParts, type CatalogueProgress } from "../scripts/catalogue";
import { table } from "../scripts/reader";

const block = (readings: number, shown: number): ReadingBlock => ({
  backend: "stand-in (hosted model), not GPU", provider: "stand-in", blocking: ["conversion_time_ms"], models: ["m"], mode: "vision", source_url: "https://example.com/a.pdf",
  pages: [{ n: 1, kind: "front" }, { n: 2, kind: "address" }], readings,
  grid: [...Array.from({ length: shown }, (_, i) => ({ page: 1, reading: `m#${i + 1}`, state: "agrees" as const })), { page: 2, reading: "m#1", state: "not shown" as const }],
  facts: [{ name: "addr_default", value: "0x48", settled_by: "vote", votes: { for: 3, of: 3 }, page: 2, feeds_code: true }],
  stats: { pages: 2, pages_in_document: 9, readings, requests: 4, cached_requests: 0, failed_requests: 0, image_tokens: null, prompt_tokens: 9000, completion_tokens: 1000, tokens_per_second: 500, page_images_per_second: 1, seconds: 20, settled: { vote: 10, run: 1, unsettled: 2 }, judge_runs: 2 },
});

describe("catalogue", () => {
  it("reads part numbers with optional datasheet URLs and comments", () => {
    expect(parseParts("# sensors\nTMP117\nSHT40 https://example.com/sht4x.pdf  # fixed\n\nINA219, not-a-url\n")).toEqual([
      { mpn: "TMP117" },
      { mpn: "SHT40", url: "https://example.com/sht4x.pdf" },
      { mpn: "INA219" },
    ]);
  });

  it("counts parts, readings and rates for the live counter", () => {
    const start = Date.parse("2026-12-03T10:00:00Z");
    let progress: CatalogueProgress = {
      started_at: new Date(start).toISOString(), updated_at: "", finished: false, backend: "b", provider: "stand-in", models: ["m"],
      parts: 3, done: 0, running: ["A", "B"], proven: 0, not_proven: 0, read_only: 0, failed: 0, readings: 0, readings_per_second: 0,
      page_images: 0, tokens: 0, tokens_per_second: 0, seconds: 0, facts: { vote: 0, run: 0, unsettled: 0 }, results: [],
    };
    progress = addResult(progress, { mpn: "A", state: "proven", readings: 3, seconds: 10 }, block(3, 3), start + 10_000);
    progress = addResult(progress, { mpn: "B", state: "not proven", readings: 3, seconds: 20 }, block(3, 3), start + 20_000);
    progress = addResult(progress, { mpn: "C", state: "failed", readings: 0, reason: "no PDF", seconds: 1 }, null, start + 20_000);
    expect(progress).toMatchObject({ done: 3, proven: 1, not_proven: 1, failed: 1, running: [], readings: 6, page_images: 6, tokens: 20000, seconds: 20, readings_per_second: 0.3, tokens_per_second: 1000, facts: { vote: 20, run: 2, unsettled: 4 } });
  });

  it("prints the table with the stand-in label on the first line", () => {
    const text = table("TMP117", block(3, 3));
    expect(text.split("\n")[0]).toContain("stand-in (hosted model), not GPU");
    expect(text).toContain("BLOCKING: conversion_time_ms");
    expect(text).toMatch(/addr_default\s+vote\s+3\/3\s+2\s+0x48/);
  });
});
