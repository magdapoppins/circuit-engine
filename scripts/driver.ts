// Datasheet to Driver for one part. Run: pnpm driver <mpn> [--url <datasheet url>] [--manufacturer <name>]
import { runDriver, summaryLine } from "../src/lib/driver/run";

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args.splice(at, 2)[1] : undefined;
  };
  const datasheetUrl = flag("--url");
  const manufacturer = flag("--manufacturer");
  const outRoot = flag("--out");
  const mpn = args[0];
  if (!mpn) {
    console.error("usage: pnpm driver <mpn> [--url <datasheet url>] [--manufacturer <name>] [--out <dir>]");
    process.exit(2);
  }
  const run = await runDriver(mpn, { datasheetUrl, manufacturer, outRoot, log: (line) => console.error(line) });
  console.log(summaryLine(run.evidence));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.stack : error);
  process.exit(1);
});
