import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compareClasses, replayAttempt } from "../scripts/replay-bench";
import { discoverAttempts, readInputs } from "../scripts/replay-inputs";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-test-"));
  roots.push(dir);
  return dir;
};
const json = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
afterEach(() => roots.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const bare = { mpn: "TMP117", files: [], spec: { datasheet_url: "https://example.test/tmp117.pdf" } };

describe("offline replay inputs", () => {
  it("rebases provenance paths, includes incomplete records and preserves separate attempts", async () => {
    const dir = root();
    const fleet = join(dir, "fleet");
    json(join(fleet, "progress.json"), { attempts: [
      { mpn: "TMP117", workdir: "/stale/worktree/part-old" },
      { mpn: "SHT40", workdir: "/stale/worktree/part-refused", result: { not_eligible: { reason: "No reproducible worked numeric or CRC example was found" } } },
    ] });
    json(join(fleet, "part-old/kit/TMP117/base.json"), { ...bare, driver_dir: "/stale/kit/_driver/DRIVER" });
    json(join(fleet, "part-old/kit/_driver/DRIVER/raw-runs.json"), []);
    json(join(dir, "seed/kit/TMP117/base.json"), bare);
    json(join(dir, "seed/seed-fleet/control/TMP117/base.json"), bare);
    json(join(dir, "seed/seed-fleet/main-state/part-inflight/kit/_staging/run1/_driver/BH1750/raw-runs.json"), []);
    json(join(dir, "proven-kit/TMP117/base.json"), bare);
    json(join(dir, "seed/seed-fleet/summary.json"), { rows: [
      { part: "TMP117", status: "not_proven" }, { part: "TMP118", status: "pending" },
    ] });
    const attempts = discoverAttempts(dir);
    expect(attempts.map(({ id }) => id)).toEqual([
      "fleet/part-old", "fleet/part-refused", "proven-kit/TMP117", "seed/kit/TMP117", "seed/seed-fleet/control/TMP117",
      "seed/seed-fleet/main-state/part-inflight/kit/_staging/run1/_driver/BH1750",
    ]);
    expect(readInputs(attempts[0]).rawDriver).toEqual([]);
    await expect(replayAttempt(attempts[1], join(dir, "tmp"))).resolves.toMatchObject({
      stage: "recorded", verdict: "cannot_judge", failure_class: "no_examples_attached",
    });
  });

  it("does not count a duplicate raw reading as a second independent vote", async () => {
    const dir = root();
    const kitDir = join(dir, "kit");
    const driverDir = join(dir, "driver");
    json(join(kitDir, "base.json"), bare);
    const stored = { pass: "examples", run: 0, structured: { worked_examples: [{ register_address_hex: "0x00", raw_hex: "0x0080", expected_value: 1 }] } };
    json(join(driverDir, "raw-runs.json"), [stored, stored]);
    const attempt = { id: "test", mpn: "TMP117", kitDir, driverDir };
    const first = await replayAttempt(attempt, join(dir, "tmp"));
    expect(first).toMatchObject({ stage: "normalisation", verdict: "cannot_judge", failure_class: "no_measurement", inputs: { driver: "raw" } });
    expect(first.reason).not.toContain("could not attach");
    json(join(driverDir, "raw-runs.json"), [stored, { ...stored, run: 1 }]);
    const second = await replayAttempt(attempt, join(dir, "tmp"));
    expect(second.reason).toContain("1 agreed numeric examples could not attach");
  });

  it("reports only changed classes within the requested comparison scope", () => {
    const before = new Map([["A", "pin_mapping"], ["B", "other"], ["C", "circuit_sanity"]]);
    const after = new Map([["A", null], ["C", "circuit_sanity"], ["D", "compile"]]);
    expect(compareClasses(before, after)).toEqual([
      { part: "A", from: "pin_mapping", to: "host_pass" },
      { part: "B", from: "other", to: "absent" },
      { part: "D", from: "absent", to: "compile" },
    ]);
    expect(compareClasses(before, after, new Set(["A", "C"]))).toEqual([{ part: "A", from: "pin_mapping", to: "host_pass" }]);
  });

  it("ignores symlinked inputs and rejects malformed JSON without leaking the payload", async () => {
    const dir = root();
    json(join(dir, "elsewhere/raw-runs.json"), []);
    symlinkSync(join(dir, "elsewhere"), join(dir, "driver"));
    const attempt = { id: "test", mpn: "TMP117", driverDir: join(dir, "driver") };
    expect(readInputs(attempt).rawDriver).toBeUndefined();
    writeFileSync(join(dir, "elsewhere/raw-runs.json"), "not valid JSON");
    await expect(replayAttempt({ ...attempt, driverDir: join(dir, "elsewhere") }, join(dir, "tmp"))).resolves.toMatchObject({
      verdict: "cannot_judge", reason: "Replay could not complete inputs (missing, invalid or incompatible input)",
    });
  });
});
