import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { recordedRuns } from "@/app/reader/recordedRuns";
import { factValue, REPLAY_SECONDS } from "@/app/reader/recording";

const results = [
  { part: "TMP117", pages: 12, agreed: 90, disputed: 6, blocking: 1, failed: 0 },
  { part: "SHT40", pages: 7, agreed: 52, disputed: 1, blocking: 4, failed: 0 },
  { part: "OPT4001", pages: 12, agreed: 102, disputed: 8, blocking: 2, failed: 4 },
  { part: "INA219", pages: 12, agreed: 97, disputed: 22, blocking: 1, failed: 5 },
];

describe("recorded reading wall", () => {
  it.each(results)("keeps $part facts, page attribution and verdicts from the record", (result) => {
    const run = recordedRuns.find(({ part }) => part === result.part)!;
    const pages = new Set(run.pages.map(({ n }) => n));
    expect(pages.size).toBe(result.pages);
    expect(run.readings).toHaveLength(6);
    expect(run.failed).toBe(result.failed);
    for (const status of ["agreed", "disputed", "blocking"] as const) {
      expect(run.facts.filter((fact) => fact.status === status)).toHaveLength(result[status]);
    }
    expect(run.facts.every(({ page }) => page === null || pages.has(page))).toBe(true);
  });

  it("uses durations, renders cached readings first, and defers untimed facts to settlement", () => {
    const sht40 = recordedRuns.find(({ part }) => part === "SHT40")!;
    expect(sht40.facts.some((fact) => fact.appearsAt === 0)).toBe(true);
    expect(sht40.facts.some((fact) => fact.appearsAt > 0 && fact.appearsAt < REPLAY_SECONDS)).toBe(true);
    expect(sht40.facts.filter(({ page }) => page === null).every(({ appearsAt }) => appearsAt === REPLAY_SECONDS)).toBe(true);
    const ina219 = recordedRuns.find(({ part }) => part === "INA219")!;
    expect(ina219.readings).toContain(REPLAY_SECONDS);
    expect(ina219.facts.find(({ name }) => name === "conversion_time_ms")?.status).toBe("blocking");
  });

  it("retains the two image-read INA219 values on PDF page 25", () => {
    const ina219 = recordedRuns.find(({ part }) => part === "INA219")!;
    for (const [name, expected] of [["circuit.decap:VS", "0.1 µF"], ["circuit.pullup_ohm", "3.3 kΩ"]]) {
      const fact = ina219.facts.find((fact) => fact.name === name)!;
      expect(fact.page).toBe(25);
      expect(factValue(name, fact.value!)).toBe(expected);
    }
  });
});
