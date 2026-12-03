import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isTeamLimit, kitEnvironment, parseParts, responseMicros, runFleet } from "../scripts/fleet";

const roots: string[] = [];
const root = () => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-test-"));
  roots.push(dir);
  return dir;
};
const parts = (n: number) => parseParts(Array.from({ length: n }, (_, i) => `TEST${i}`).join("\n"));
const env = { HOME: "/home/test", NODE_ENV: "test" } as const;
const report = (cwd: string, status = "proven") => writeFileSync(join(cwd, "result.json"), JSON.stringify({
  status, proven: status === "proven", first_failing_gate: null, not_eligible: null, wall_seconds: 0,
  mutation_score: { rejected: 8, planted: 10 }, datasheet_revision: "Rev. B",
}));
afterEach(() => roots.splice(0).forEach(path => rmSync(path, { recursive: true, force: true })));

it("normalizes, de-duplicates, and does not echo invalid part text", () => {
  expect(parseParts("# heading\n tmp117 # source\nTMP117\n../../private\nSHT41-AD1P-R2\n")).toEqual([
    { mpn: "TMP117", eligible: true }, { mpn: "line 4", eligible: false }, { mpn: "SHT41-AD1P-R2", eligible: true },
  ]);
});

it("uses only the team config and keeps vendor credentials away from the generator", () => {
  const parent = { ...env, CLAUDE_CONFIG_DIR: "/old", CLAUDECODE: "1", ANTHROPIC_API_KEY: "test", DRIVER_LLM_CMD: "test", KEENABLE_API_KEY: "test", NODE_OPTIONS: "test" };
  expect(kitEnvironment(parent)).toEqual({ NODE_ENV: "production", HOME: env.HOME, CLAUDE_CONFIG_DIR: "/home/test/.claude-team", KEENABLE_API_KEY: "test" });
  expect(kitEnvironment(parent, false)).not.toHaveProperty("KEENABLE_API_KEY");
});

it("counts top-level or per-document usage without double counting", () => {
  const usage = (amount: number) => ({ usage: { cost: { amount, currency: "USD" } } });
  expect(responseMicros({ ...usage(0.004), results: [usage(0.004)] })).toBe(4000);
  expect(responseMicros({ results: [usage(0.004), usage(0.008)] })).toBe(12000);
  expect(responseMicros({ results: [] })).toBeNull();
  expect(isTeamLimit("You've hit your limit · resets 6pm")).toBe(true);
  expect(isTeamLimit("rate_limit_error")).toBe(true);
  expect(isTeamLimit("limit switch invalid")).toBe(false);
});

describe("fleet scheduler", () => {
  it("runs at most three at once in separate workdirs and skips every completed part on resume", async () => {
    const stateDir = root();
    const dirs = new Set<string>();
    let active = 0, peak = 0;
    const dispatch = vi.fn(async (_part: string, cwd: string) => {
      dirs.add(cwd);
      peak = Math.max(peak, ++active);
      await new Promise<void>(resolve => setImmediate(resolve));
      report(cwd);
      --active;
    });
    const result = await runFleet(parts(8), { stateDir, env, dispatch });
    expect(peak).toBe(3);
    expect(dirs.size).toBe(8);
    expect(result.rows.every(row => row.status === "proven")).toBe(true);
    expect(result.rows[0]).toMatchObject({ mutation_score: { rejected: 8, planted: 10 }, datasheet_revision: "Rev. B" });
    expect(JSON.stringify(result)).not.toContain("keenable");
    await runFleet(parts(8), { stateDir, env, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(8);
  });

  it("persists a lifetime cap and never redispatches a failed subprocess", async () => {
    const stateDir = root();
    const dispatch = vi.fn(async () => { throw new Error("fake process failed"); });
    const summary = await runFleet(parts(30), { stateDir, env, dispatch });
    expect(summary.stop).toBe("dispatch_cap");
    expect(summary.rows.filter(row => row.status === "error")).toHaveLength(24);
    expect(summary.rows.filter(row => row.status === "pending")).toHaveLength(6);
    await runFleet(parts(30), { stateDir, env, dispatch });
    expect(dispatch).toHaveBeenCalledTimes(24);
  });

  it("recovers a finished child from disk after the coordinator stops before saving its result", async () => {
    const stateDir = root();
    const dispatch = vi.fn(async (_part: string, cwd: string) => { report(cwd); });
    await runFleet(parts(1), { stateDir, env, dispatch });
    const path = join(stateDir, "progress.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.attempts[0].result = null;
    writeFileSync(path, JSON.stringify(state));
    expect((await runFleet(parts(1), { stateDir, env, dispatch })).rows[0].status).toBe("proven");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("stops dispatching once metered spend crosses the budget", async () => {
    const stateDir = root();
    const dispatch = vi.fn(async (_part: string, cwd: string) => {
      writeFileSync(join(cwd, "meter.json"), JSON.stringify({ micros: 1_510_000, pending: 0, unknown: 0 }));
      report(cwd);
    });
    const summary = await runFleet(parts(8), { stateDir, env, dispatch, concurrency: 1 });
    expect(summary.stop).toBe("budget");
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(readFileSync(join(stateDir, "progress.json"), "utf8")).keenable.cumulative_usd).toBe(3.02);
  });

  it("stops on a durable team-limit marker and keeps it across normal resumes", async () => {
    const stateDir = root();
    const dispatch = vi.fn(async (_part: string, cwd: string) => {
      writeFileSync(join(dirname(cwd), "team-limit"), "true");
      report(cwd, "team_limit");
    });
    expect((await runFleet(parts(8), { stateDir, env, dispatch, concurrency: 1 })).stop).toBe("team_limit");
    expect((await runFleet(parts(8), { stateDir, env, dispatch })).stop).toBe("team_limit");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});
