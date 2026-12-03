// Markdown table rows from out/<mpn>/evidence.json. Run: pnpm tsx scripts/driver-table.ts SHT40 TMP117 ...
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Evidence } from "../src/lib/driver/run";

const parts = process.argv.slice(2);
const rows: Evidence[] = parts.map((part) => JSON.parse(readFileSync(join("out", part, "evidence.json"), "utf8")) as Evidence);

console.log("| part | datasheet | facts agreed / disputed | repair rounds | compiled | examples passed | proven | seconds | Keenable cost |");
console.log("|---|---|---|---|---|---|---|---|---|");
for (const e of rows) {
  const host = e.datasheet_url ? new URL(e.datasheet_url).hostname : "none";
  console.log(
    `| ${e.mpn} | ${host} | ${e.facts.agreed} / ${e.facts.disputed} | ${e.repair_rounds} | ${e.compiled ? "yes" : "no"} | ${e.examples_passed} of ${e.worked_examples} | ${e.proven ? "**yes**" : "no"} | ${e.seconds.total} |`,
  );
}
const sorted = rows.map((e) => e.seconds.total).sort((a, b) => a - b);
const median = sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
console.log(`\nproven ${rows.filter((e) => e.proven).length} of ${rows.length}; median ${median} s`);
for (const e of rows) console.log(`- ${e.mpn}: ${e.verdict}${e.prompt_names_part ? " [PROMPT NAMED THE PART]" : ""}`);
