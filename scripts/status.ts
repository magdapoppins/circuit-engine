// Status line from the shell:
//   pnpm exec tsx --env-file-if-exists=.env.local scripts/status.ts "Bosch Sensortec:BMP180" MPU-6050
//   ... scripts/status.ts --file parts.txt --out results.json     (one "maker:mpn" per line)
import { readFileSync, writeFileSync } from "node:fs";
import { getStatus, type PartStatus } from "../src/lib/status";

const args = process.argv.slice(2);
const option = (name: string) => {
  const at = args.indexOf(name);
  return at < 0 ? undefined : args.splice(at, 2)[1];
};
const out = option("--out");
const file = option("--file");
const fresh = args.includes("--fresh");
const lines = file ? readFileSync(file, "utf8").split("\n") : [];
const parts = [...lines, ...args.filter((a) => a !== "--fresh")].map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));

if (!parts.length) {
  console.error('usage: scripts/status.ts [--file list] [--out json] [--fresh] "Maker:MPN" ...');
  process.exit(2);
}

const results: PartStatus[] = [];
for (const part of parts) {
  const colon = part.indexOf(":");
  const [manufacturer, mpn] = colon < 0 ? [undefined, part] : [part.slice(0, colon), part.slice(colon + 1)];
  const s = await getStatus(mpn, { manufacturer, fresh });
  results.push(s);
  if (out) writeFileSync(out, JSON.stringify(results, null, 1));
  console.log(
    `${s.mpn}  ${s.verdict.toUpperCase()}  ${s.headline}  | lifecycle ${s.lifecycle.value} | $${s.price.usd_qty1 ?? "?"} / $${s.price.usd_qty100 ?? "?"} | stock ${s.stock.total ?? "?"} | ${(s.latency_ms / 1000).toFixed(1)}s $${s.keenable_cost_usd}`,
  );
  for (const reason of s.reasons) console.log(`    - ${reason}`);
  for (const c of s.lifecycle.sources) console.log(`    ${c.source} ${c.value} "${c.term}" ${c.via} ${c.url}`);
}
