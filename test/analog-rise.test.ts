import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateSpice } from "../scripts/busmc/validate-spice";
import { renderEdges } from "../src/lib/analog/plot";
import { CAPACITANCES_PF, kitPullups, limits, measureRise, measureRiseWindow, simulateRcRelease, simulateRiseTime, verdict } from "../src/lib/analog/rise-time";

const tmp117 = { supplyV: 3.3, resistanceOhm: 5000 };
const ngspice = process.env.NGSPICE_BIN || "ngspice";
const hasNgspice = !!process.env.NGSPICE_BIN || spawnSync(ngspice, ["--version"], { timeout: 1000 }).status === 0;

describe("I2C rise-time check", () => {
  it("takes only actual pull-ups to the rail, independently for each bus net", () => {
    const mcu = { rail: { net: "3V3", voltage: 3.3 }, sda: { net: "BUS_D" }, scl: { net: "BUS_C" } };
    const resistor = (a: string, b: string, value: number) => ({ a, b, value, kind: "resistor", purpose: "pullup" } as const);
    const sda = resistor("BUS_D", "3V3", 5000);
    const misleading = resistor("3V3", "OTHER", 1000);
    expect(kitPullups({ mcu, passives: [sda, misleading, resistor("BUS_D", "GND", 1000), resistor("3V3", "BUS_D", 5000), resistor("3V3", "BUS_C", 6000)] }))
      .toEqual([{ name: "SDA", net: "BUS_D", supplyV: 3.3, resistanceOhm: 2500 }, { name: "SCL", net: "BUS_C", supplyV: 3.3, resistanceOhm: 6000 }]);
    expect(() => kitPullups({ mcu, passives: [sda, misleading] })).toThrow("SCL: no valid pull-up");
  });

  it("keeps ideal timing and the 3 mA sink budget separate", () => {
    const budget = limits(tmp117);
    expect(budget.minPullupOhm).toBeCloseTo(966.67, 2);
    expect(budget.meets3mASinkBudget).toBe(true);
    expect(limits({ ...tmp117, resistanceOhm: 800 }).meets3mASinkBudget).toBe(false);
    expect(budget.modes.map(m => Math.round(m.maxCapacitancePf * 10) / 10)).toEqual([236, 70.8, 28.3]);
  });

  it("interpolates threshold crossings between samples and rejects a missing crossing", () => {
    const samples = [{ seconds: 0, volts: 0 }, { seconds: 100e-9, volts: 1 }, { seconds: 250e-9, volts: 2 }];
    const rise = measureRise(samples, 2);
    expect(rise.at30 * 1e9).toBeCloseTo(60);
    expect(rise.at70 * 1e9).toBeCloseTo(160);
    expect(rise.riseNs).toBeCloseTo(100);
    expect(() => measureRise(samples, 3.3)).toThrow("did not cross");
  });

  it("reports a missing simulator instead of substituting an analytical trace", () => {
    expect(() => simulateRiseTime(tmp117, "/ngspice-not-installed-firstack")).toThrow("ngspice not found; rise-time simulation skipped");
  });

  it("rejects invalid transient inputs before invoking ngspice", () => {
    const missing = { ngspice: "/ngspice-not-installed-firstack" };
    for (const caps of [[], [25, 0], [Infinity], [NaN]]) {
      expect(() => simulateRcRelease(tmp117, caps, missing)).toThrow("finite positive capacitances");
    }
    expect(() => simulateRcRelease(tmp117, [25], { ...missing, initialV: NaN })).toThrow("finite initial voltage");
  });

  it.skipIf(!hasNgspice)("uses arbitrary capacitances and starts the transient at 0.4 V", () => {
    const caps = [17.25, 91.5, 17.25];
    const edges = simulateRcRelease(tmp117, caps, { initialV: 0.4, ngspice });
    expect(edges.map(e => e.capacitancePf)).toEqual(caps);
    for (const { capacitancePf, samples } of edges) {
      expect(samples[0]).toEqual({ seconds: 0, volts: 0.4 });
      expect(samples[1].volts).toBeCloseTo(0.4, 2);
      const tauNs = tmp117.resistanceOhm * capacitancePf / 1000;
      expect(measureRise(samples, 3.3).riseNs).toBeCloseTo(tauNs * Math.log(0.7 / 0.3), 1);
      const window = measureRiseWindow(samples, 3.3, 0.25, 0.75);
      expect(window.atLower * 1e9).toBeCloseTo(tauNs * Math.log((3.3 - 0.4) / (3.3 * 0.75)), 1);
      expect(window.riseNs).toBeCloseTo(tauNs * Math.log(3), 1);
    }
  });

  it.skipIf(!hasNgspice)("checks real ngspice transients against the closed form and plots three traces", () => {
    const run = simulateRiseTime(tmp117, ngspice);
    expect(run.edges.map(e => e.capacitancePf)).toEqual(CAPACITANCES_PF);
    expect(run.edges.every(e => e.relativeError <= 0.05)).toBe(true);
    const edge = run.edges.find(e => e.capacitancePf === 100)!;
    expect(edge.riseNs).toBeCloseTo(423.65, 1);
    expect(edge.withinRiseLimit).toEqual({ "standard mode": true, "fast mode": false, "fast-mode plus": false });
    expect(verdict(run)).toContain("5 kOhm at 3.3 V: fast mode up to 70.8 pF; standard mode up to 236 pF");
    const svg = renderEdges(run);
    expect(svg).toContain("ngspice");
    expect(svg.match(/class="s\d"/g)).toHaveLength(3);
    expect(svg).not.toMatch(/NaN|Infinity/);
  });
});

describe("Monte Carlo ngspice corner validation", () => {
  const nominal = { resistance_ohm: 5000, capacitance_pf: 100, rail_v: 3.3,
    rise_ns: 500 * Math.log(0.7 / 0.3), load_ma_at_0_4_v: 0.58 };
  const receipt = (other: unknown) => Buffer.from(JSON.stringify({ scenarios: [
    { id: "bus", corners: { nominal, other } },
  ] }) + "\n");

  it.each([
    [{ capacitance_pf: 0 }, "capacitance_pf"],
    [{ resistance_ohm: "5000" }, "resistance_ohm"],
    [{ rail_v: 1.5 }, "25% of rail_v"],
    [{ rise_ns: null }, "rise_ns"],
    [{ load_ma_at_0_4_v: -1 }, "load_ma_at_0_4_v"],
  ])("rejects an invalid corner before invoking ngspice (%s)", (override, field) => {
    expect(() => validateSpice(receipt({ ...nominal, ...override }), "/ngspice-not-installed-firstack")).toThrow(`bus/other: ${field}`);
  });

  it.skipIf(!hasNgspice)("checks ideal-clamp current and records out-of-tolerance predictions", () => {
    const input = receipt({ ...nominal, rise_ns: 400, load_ma_at_0_4_v: 0.7 });
    const result = validateSpice(input, ngspice);
    expect(result.pass).toBe(false);
    expect(result.run.counts).toEqual({ scenarios: 1, corners: 2, passed: 1, failed: 1 });
    expect(result.run.input_sha256).toBe(createHash("sha256").update(input).digest("hex"));
    const [good, bad] = result.corners;
    expect(good.load_ma_at_0_4_v.measured).toBeCloseTo(0.58, 10);
    expect(good.mcu_25_75_ns.measured).toBeCloseTo(500 * Math.log(3), 1);
    expect(bad.rise_ns.relative_error).toBeGreaterThan(0.01);
    expect(bad.load_ma_at_0_4_v.relative_error).toBeGreaterThan(0.01);
  });
});
