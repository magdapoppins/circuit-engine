import { parseArgs } from "node:util";
import { ComparisonError } from "../src/lib/twodrivers/memory";
import { compareDrivers } from "../src/lib/twodrivers/run";

const usage = `Usage: pnpm exec tsx --env-file-if-exists=.env.local scripts/twodrivers.ts <mpn>
       [--kit-dir <dir with base.json> | [--url <datasheet URL>] [--manufacturer <name>]]
       [--out <root>] [--json]
Requires DRIVER_LLM_CMD. Without --kit-dir, reads the spec and circuit facts from Keenable once.
Each run writes a new out/twodrivers/<mpn>-*/comparison.json by default.`;

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "kit-dir": { type: "string" }, url: { type: "string" }, manufacturer: { type: "string" },
      out: { type: "string" }, json: { type: "boolean" }, help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  if (positionals.length !== 1 || (values["kit-dir"] !== undefined && (values.url !== undefined || values.manufacturer !== undefined))) {
    console.error(usage);
    process.exitCode = 2;
    return;
  }
  const report = await compareDrivers(positionals[0], { kitDir: values["kit-dir"], datasheetUrl: values.url, manufacturer: values.manufacturer, outRoot: values.out });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    const lamp = (pass: boolean) => pass ? "pass" : "FAIL";
    console.log(`${report.mpn}: same production kit gate for both arms (${report.shared.workedExamples} worked examples)`);
    for (const [label, arm] of [["A memory", report.A], ["B datasheet", report.B]] as const) {
      const circuit = arm.compile.circuit.skipped ? "skipped" : lamp(arm.compile.circuit.pass);
      console.log(`${label}: driver compile ${lamp(arm.compile.driver.pass)}; circuit compile ${circuit}; first contact ${lamp(arm.firstContact.pass)}; examples ${arm.examples.passed}/${arm.examples.total} ${lamp(arm.examples.pass)}; ${arm.seconds.toFixed(1)} s`);
      console.log(`  ${arm.verdict}`);
    }
    console.log(`Report: ${report.outDir}/comparison.json`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof ComparisonError ? error.message : `Two-driver comparison could not complete.\n${usage}`);
  process.exitCode = 1;
});
