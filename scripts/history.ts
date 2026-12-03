import { ApiError } from "../src/lib/http";
import { measureHistory } from "../src/lib/history";
import { knownProducts } from "../src/lib/history/makers";
import { pollWatches } from "../src/lib/history/monitors";

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--poll") {
  try {
    console.log(JSON.stringify(await pollWatches()));
  } catch {
    console.error("Watch polling failed.");
    process.exitCode = 1;
  }
} else {
  // Run the entire twelve-part cohort, or give one or more MPNs to repeat just those measurements.
  for (const mpn of args.length ? args : Object.keys(knownProducts)) {
    try {
      const result = await measureHistory(mpn);
      // Do not export source text, even the short internal evidence snippets.
      const { captures, ...derived } = result.history;
      console.log(JSON.stringify({ ...result, history: { ...derived, captures: captures.map(({ acquired_at, lifecycle, datasheet_rev }) => ({ acquired_at, lifecycle, datasheet_rev })) } }));
    } catch (error) {
      console.error(`Measurement failed: ${error instanceof ApiError ? `Keenable HTTP ${error.status}` : "history unavailable"}`);
      process.exitCode = 1;
    }
  }
}
