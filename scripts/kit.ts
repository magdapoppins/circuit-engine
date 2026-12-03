// One kit for one part: pnpm kit <mpn> [--mutate <name>|all] [--fresh] [--driver-dir <dir>] [--url <datasheet url>] [--out <dir>]
// Mutations: no-pullups, flip-strap, swap-bus, driver-address, rail-5v (must fail);
// probes cap-value, pullup-10k, pin-numbers, spare-pin-grounded (wrong circuits, to see what the gate misses).
import { isMutation, MUTATIONS, runKit, summaryLine, type Mutation } from "../src/lib/kit/kit";

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args.splice(at, 2)[1] : undefined;
  };
  const has = (name: string) => {
    const at = args.indexOf(name);
    if (at >= 0) args.splice(at, 1);
    return at >= 0;
  };
  const mutate = flag("--mutate");
  const datasheetUrl = flag("--url");
  const manufacturer = flag("--manufacturer");
  const driverDir = flag("--driver-dir");
  const outRoot = flag("--out");
  const fresh = has("--fresh");
  const json = has("--json");
  const mpn = args[0];
  if (!mpn || (mutate && mutate !== "all" && !isMutation(mutate))) {
    console.error(`usage: pnpm kit <mpn> [--mutate ${MUTATIONS.join("|")}|all] [--fresh] [--driver-dir <dir>] [--url <datasheet url>] [--out <dir>] [--json]`);
    process.exit(2);
  }
  const log = (line: string) => console.error(line);
  const options = { datasheetUrl, manufacturer, driverDir, outRoot, log };
  const base = await runKit(mpn, { ...options, fresh });
  console.log(json ? JSON.stringify({ ...base, svg: undefined }, null, 1) : summaryLine(base));
  const list: Mutation[] = mutate === "all" ? [...MUTATIONS] : mutate ? [mutate as Mutation] : [];
  for (const name of list) {
    const run = await runKit(mpn, { ...options, mutate: name });
    console.log(json ? JSON.stringify({ ...run, svg: undefined }, null, 1) : summaryLine(run));
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
