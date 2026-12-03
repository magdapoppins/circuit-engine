import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import type { Circuit } from "../kit/circuit";

const RC_FACTOR = Math.log(0.7 / 0.3); // t70 − t30 when the initial voltage is at or below 30% of the rail
export const CAPACITANCES_PF = [10, 25, 50, 100, 200, 300, 400] as const;
export const MODES = [
  { name: "standard mode", limitNs: 1000 },
  { name: "fast mode", limitNs: 300 },
  { name: "fast-mode plus", limitNs: 120 },
] as const;

export type Sample = { seconds: number; volts: number };
export type Pullup = { supplyV: number; resistanceOhm: number };

type PullupCircuit = {
  mcu: Pick<Circuit["mcu"], "rail"> & { sda: { net: string }; scl: { net: string } };
  passives: readonly Pick<Circuit["passives"][number], "kind" | "purpose" | "a" | "b" | "value">[];
};

export function kitPullups(circuit: PullupCircuit) {
  const { rail, sda, scl } = circuit.mcu;
  if (!Number.isFinite(rail.voltage) || rail.voltage <= 0) throw new Error("Kit must have a positive pull-up rail voltage");
  return ([{ name: "SDA", net: sda.net }, { name: "SCL", net: scl.net }] as const).map(({ name, net }) => {
    const resistors = circuit.passives.filter(({ kind, purpose, a, b }) => kind === "resistor" && purpose === "pullup" &&
      ((a === rail.net && b === net) || (b === rail.net && a === net)));
    if (!resistors.length || resistors.some(({ value }) => !Number.isFinite(value) || value <= 0)) {
      throw new Error(`${name}: no valid pull-up to ${rail.net}`);
    }
    return { name, net, supplyV: rail.voltage, resistanceOhm: 1 / resistors.reduce((sum, { value }) => sum + 1 / value, 0) };
  });
}

function crossing(samples: readonly Sample[], threshold: number): number {
  for (let i = 1; i < samples.length; i++) {
    const a = samples[i - 1], b = samples[i];
    if (a.volts <= threshold && b.volts > threshold) {
      return a.seconds + (b.seconds - a.seconds) * (threshold - a.volts) / (b.volts - a.volts);
    }
  }
  throw new Error(`ngspice trace did not cross ${threshold} V`);
}

export function measureRiseWindow(samples: readonly Sample[], supplyV: number, lower: number, upper: number) {
  const atLower = crossing(samples, supplyV * lower);
  const atUpper = crossing(samples, supplyV * upper);
  return { atLower, atUpper, riseNs: (atUpper - atLower) * 1e9 };
}

export function measureRise(samples: Sample[], supplyV: number) {
  const { atLower: at30, atUpper: at70, riseNs } = measureRiseWindow(samples, supplyV, 0.3, 0.7);
  return { at30, at70, riseNs };
}

export function limits({ supplyV, resistanceOhm }: Pullup) {
  const minPullupOhm = Math.max(0, (supplyV - 0.4) / 0.003);
  return {
    minPullupOhm,
    meets3mASinkBudget: resistanceOhm >= minPullupOhm,
    modes: MODES.map(mode => ({ ...mode, maxCapacitancePf: mode.limitNs * 1000 / (RC_FACTOR * resistanceOhm) })),
  };
}

export function simulateRcRelease(
  { supplyV, resistanceOhm }: Pullup,
  capacitancesPf: readonly number[],
  { initialV = 0, ngspice = "ngspice" } = {},
): { capacitancePf: number; samples: Sample[] }[] {
  if (!Number.isFinite(resistanceOhm) || resistanceOhm <= 0 || !Number.isFinite(supplyV) || supplyV <= 0) {
    throw new Error("Expected a finite positive pull-up resistance and rail voltage");
  }
  if (capacitancesPf.length === 0 || [...capacitancesPf].some(pf => !Number.isFinite(pf) || pf <= 0)) {
    throw new Error("Expected one or more finite positive capacitances");
  }
  if (!Number.isFinite(initialV)) throw new Error("Expected a finite initial voltage");
  const minPf = Math.min(...capacitancesPf), maxPf = Math.max(...capacitancesPf);
  const dt = resistanceOhm * minPf * 1e-12 / 40;
  const end = resistanceOhm * maxPf * 1e-12 * 5;
  if (!(dt > 0) || !Number.isFinite(end)) throw new Error("RC time scale is out of range");
  // Avoid a long fixed-step trace when the time scales differ widely.
  if (maxPf / minPf > 40) {
    return capacitancesPf.flatMap(pf => simulateRcRelease({ supplyV, resistanceOhm }, [pf], { initialV, ngspice }));
  }
  const dir = mkdtempSync(join(tmpdir(), "firstack-rise-"));
  try {
    const nodes = capacitancesPf.map((_, i) => `bus${i}`);
    // At t=0 the ideal open drain has just released a bus previously held low.
    const deck = ["I2C open-drain release (ideal lumped RC)", `Vrail rail 0 ${supplyV}`,
      ...capacitancesPf.flatMap((pf, i) => [`R${i} rail ${nodes[i]} ${resistanceOhm}`, `C${i} ${nodes[i]} 0 ${pf * 1e-12} ic=${initialV}`]),
      ".control", "set wr_singlescale", "set numdgt=15", `tran ${dt} ${end} 0 ${dt} uic`,
      `wrdata edge.dat ${nodes.map(n => `v(${n})`).join(" ")}`, "quit", ".endc", ".end", ""].join("\n");
    writeFileSync(join(dir, "rise.cir"), deck);
    const executable = ngspice.includes(sep) ? resolve(ngspice) : ngspice;
    const run = spawnSync(executable, ["-n", "-b", "rise.cir"], { cwd: dir, encoding: "utf8", timeout: 10_000 });
    if (run.error && "code" in run.error && run.error.code === "ENOENT") throw new Error("ngspice not found; rise-time simulation skipped. Install it or pass --ngspice /path/to/ngspice.");
    if (run.error || run.status !== 0) throw new Error(`ngspice failed: ${run.error?.message ?? run.stderr.trim()}`);
    const rows = readFileSync(join(dir, "edge.dat"), "utf8").trim().split("\n").map(line => line.trim().split(/\s+/).map(Number));
    if (!rows.length || rows.some((row, i) => row.length !== nodes.length + 1 || row.some(n => !Number.isFinite(n)) || row[0] <= (i === 0 ? 0 : rows[i - 1][0]))) {
      throw new Error("Invalid ngspice transient data");
    }
    return capacitancesPf.map((capacitancePf, i) => ({
      capacitancePf, samples: [{ seconds: 0, volts: initialV }, ...rows.map(row => ({ seconds: row[0], volts: row[i + 1] }))],
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function simulateRiseTime(pullup: Pullup, ngspice = "ngspice") {
  const { supplyV, resistanceOhm } = pullup;
  const edges = simulateRcRelease(pullup, CAPACITANCES_PF, { ngspice }).map(({ capacitancePf, samples }) => {
    const { at30, at70, riseNs } = measureRise(samples, supplyV);
    const expectedNs = RC_FACTOR * resistanceOhm * capacitancePf / 1000;
    const relativeError = Math.abs(riseNs / expectedNs - 1);
    if (relativeError > 0.05) throw new Error(`ngspice and 0.8473 RC differ by ${(relativeError * 100).toFixed(2)}% at ${capacitancePf} pF`);
    return { capacitancePf, at30, at70, riseNs, expectedNs, relativeError,
      withinRiseLimit: Object.fromEntries(MODES.map(mode => [mode.name, riseNs <= mode.limitNs])), samples };
  });
  return { ...pullup, ...limits(pullup), edges };
}

export type RiseTimeRun = ReturnType<typeof simulateRiseTime>;

export function verdict(run: RiseTimeRun): string {
  const max = (i: number) => Number(run.modes[i].maxCapacitancePf.toPrecision(3));
  return `${Number((run.resistanceOhm / 1000).toPrecision(4))} kOhm at ${run.supplyV} V: fast mode up to ${max(1)} pF; standard mode up to ${max(0)} pF; fast-mode plus up to ${max(2)} pF (ideal RC, rise-time limits only)`;
}
