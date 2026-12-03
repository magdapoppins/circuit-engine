import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderEdges } from "../src/lib/analog/plot";
import { kitPullups, simulateRiseTime, verdict } from "../src/lib/analog/rise-time";
import type { Circuit } from "../src/lib/kit/circuit";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: { ngspice: { type: "string" } } });
  if (positionals.length !== 2) throw new Error("Usage: pnpm exec tsx scripts/rise-time.ts <circuit.json> <output-dir> [--ngspice /path/to/ngspice]");
  const [file, out] = positionals;
  const circuit = JSON.parse(readFileSync(file, "utf8")) as Circuit;
  const [sda, scl] = kitPullups(circuit);
  const groups = sda.resistanceOhm === scl.resistanceOhm ? [{ label: "SDA/SCL", file: "rise-time.svg", pullup: sda }] : [
    { label: "SDA", file: "rise-time-sda.svg", pullup: sda }, { label: "SCL", file: "rise-time-scl.svg", pullup: scl },
  ];
  const bin = values.ngspice?.includes("/") ? resolve(values.ngspice) : values.ngspice;
  const reports = groups.map(group => ({ ...group, run: simulateRiseTime(group.pullup, bin) }));
  mkdirSync(out, { recursive: true });
  for (const { label, file, run } of reports) {
    console.log(`${label}: ${verdict(run)}`);
    console.log(`  3 mA at VOL = 0.4 V requires at least ${run.minPullupOhm.toFixed(1)} Ohm: ${run.meets3mASinkBudget ? "within" : "exceeds"} sink budget`);
    for (const edge of run.edges) {
      const modes = run.modes.map(({ name }) => `${name}: ${edge.withinRiseLimit[name] ? "within" : "over"}`).join(", ");
      console.log(`  ${edge.capacitancePf} pF: ${edge.riseNs.toFixed(2)} ns (${modes})`);
    }
    writeFileSync(join(out, file), renderEdges(run));
  }
  writeFileSync(join(out, "rise-time.json"), JSON.stringify({ model: "Ngspice ideal lumped RC; not a hardware measurement", lines: reports.map(({ label, file, run }) => ({
    label, plot: file, ...run, edges: run.edges.map(({ capacitancePf, riseNs, expectedNs, relativeError, withinRiseLimit }) => ({
      capacitancePf, riseNs, expectedNs, relativeError, withinRiseLimit,
    })),
  })) }, null, 2) + "\n");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
