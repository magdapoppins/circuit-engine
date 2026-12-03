import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { measureRise, measureRiseWindow, simulateRcRelease } from "../../src/lib/analog/rise-time";

const CLAMP_V = 0.4;
const MAX_RELATIVE_ERROR = 0.01;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCorners(input: unknown) {
  if (!isRecord(input) || !Array.isArray(input.scenarios) || input.scenarios.length === 0) {
    throw new Error("Expected a non-empty scenarios array");
  }
  const scenarios: unknown[] = input.scenarios;
  return scenarios.map((scenario, i) => {
    if (!isRecord(scenario) || typeof scenario.id !== "string" || !scenario.id.trim() ||
        !isRecord(scenario.corners) || Object.keys(scenario.corners).length === 0) {
      throw new Error(`scenarios[${i}]: expected an id and non-empty corners object`);
    }
    const id = scenario.id;
    return Object.entries(scenario.corners).map(([name, corner]) => {
      const label = `${id}/${name}`;
      if (!name.trim() || !isRecord(corner)) throw new Error(`${label}: invalid corner`);
      const positive = (field: string) => {
        const value = corner[field];
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
          throw new Error(`${label}: ${field} must be a finite positive number`);
        }
        return value;
      };
      const resistanceOhm = positive("resistance_ohm");
      const capacitancePf = positive("capacitance_pf");
      const supplyV = positive("rail_v");
      const riseNs = positive("rise_ns");
      const loadMa = positive("load_ma_at_0_4_v");
      if (supplyV * 0.25 < CLAMP_V) throw new Error(`${label}: 25% of rail_v is below the 0.4 V start`);
      const tau = resistanceOhm * capacitancePf * 1e-12;
      const mcuNs = Math.log(3) * tau * 1e9;
      if (!(tau / 40 > 0) || !Number.isFinite(mcuNs)) throw new Error(`${label}: RC time scale is out of range`);
      return { id, name, resistanceOhm, capacitancePf, supplyV, riseNs, loadMa, mcuNs };
    });
  });
}

function spice(ngspice: string, args: string[], input?: string) {
  const run = spawnSync(ngspice, args, { input, encoding: "utf8", timeout: 10_000 });
  if (run.error || run.status !== 0) throw new Error(`ngspice failed: ${run.error?.message ?? run.stderr.trim()}`);
  return run.stdout;
}

function measureLoadMa(ngspice: string, supplyV: number, resistanceOhm: number) {
  // Positive current flows from the pull-up into the positive terminal of the ideal clamp.
  const output = spice(ngspice, ["-n", "-b"], ["Ideal pull-up DC load (not a device model)",
    `Vrail rail 0 ${supplyV}`, `Rpull rail bus ${resistanceOhm}`, `Vclamp bus 0 ${CLAMP_V}`,
    ".control", "set numdgt=15", "op", "print i(vclamp)", "quit", ".endc", ".end", ""].join("\n"));
  return Number(output.match(/^i\(vclamp\)\s*=\s*(\S+)\s*$/im)?.[1]) * 1000;
}

function compare(predicted: number, measured: number) {
  const absolute_error = Math.abs(measured - predicted);
  const relative_error = absolute_error / predicted;
  if (!(measured > 0) || !Number.isFinite(relative_error)) throw new Error("Invalid ngspice measurement or comparison");
  return { predicted, measured, absolute_error, relative_error };
}

export function validateSpice(input: Buffer, ngspice = "ngspice") {
  const start = performance.now();
  const scenarios = parseCorners(JSON.parse(input.toString("utf8")));
  const version = spice(ngspice, ["--version"]).match(/\bngspice-\S+/i)?.[0];
  if (!version) throw new Error("Could not identify ngspice version");
  const corners = scenarios.flat().map(corner => {
    const { id, name, supplyV, resistanceOhm, capacitancePf, riseNs, loadMa, mcuNs } = corner;
    try {
      const [{ samples }] = simulateRcRelease({ supplyV, resistanceOhm }, [capacitancePf], { initialV: CLAMP_V, ngspice });
      const rise_ns = compare(riseNs, measureRise(samples, supplyV).riseNs);
      const mcu_25_75_ns = compare(mcuNs, measureRiseWindow(samples, supplyV, 0.25, 0.75).riseNs);
      const load_ma_at_0_4_v = compare(loadMa, measureLoadMa(ngspice, supplyV, resistanceOhm));
      const pass = [rise_ns, mcu_25_75_ns, load_ma_at_0_4_v].every(check => check.relative_error <= MAX_RELATIVE_ERROR);
      return { id, corner: name, resistance_ohm: resistanceOhm, capacitance_pf: capacitancePf, rail_v: supplyV,
        rise_ns, mcu_25_75_ns, load_ma_at_0_4_v, pass };
    } catch (error) {
      throw new Error(`${id}/${name}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  });
  const failed = corners.filter(corner => !corner.pass).length;
  return {
    pass: failed === 0,
    model: "ideal lumped RC release and ideal voltage-clamp DC load; not a device model",
    initial_v: CLAMP_V,
    clamp_v: CLAMP_V,
    max_relative_error: MAX_RELATIVE_ERROR,
    run: {
      hostname: hostname(), cpu_model: cpus()[0]?.model ?? null, gpu: null,
      counts: { scenarios: scenarios.length, corners: corners.length, passed: corners.length - failed, failed },
      wall_time_s: (performance.now() - start) / 1000,
      slurm_job_id: process.env.SLURM_JOB_ID ?? null, ngspice_version: version,
      input_sha256: createHash("sha256").update(input).digest("hex"),
    },
    corners,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [input, output, ngspice, ...rest] = process.argv.slice(2);
    if (!input || !output || rest.length) {
      throw new Error("Usage: pnpm exec tsx scripts/busmc/validate-spice.ts <mc-receipt.json> <output.json> [ngspice executable]");
    }
    if (resolve(input) === resolve(output)) throw new Error("Input and output must be different files");
    const receipt = validateSpice(readFileSync(input), ngspice);
    writeFileSync(output, JSON.stringify(receipt, null, 2) + "\n");
    if (!receipt.pass) throw new Error(`${receipt.run.counts.failed} corner(s) exceeded the 1% tolerance; see ${output}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
