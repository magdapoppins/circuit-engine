// Record the replay fixture for the kit screen (?replay=1): one real passing run and one real "flip-strap" run
// against a running server, as the frames the screen saw while polling.
// Run: pnpm record:replay [--base http://localhost:3100] [--mpn TMP117]   (uses KIT_DEMO_API_KEY; costs one credit)
import { writeFileSync } from "node:fs";
import { createApiClient } from "../src/lib/ui/kitClient";
import type { KitRun, Mutation } from "../src/lib/ui/kitTypes";
import type { ReplayFixture, ReplayRun } from "../src/lib/ui/replayKit";

const args = process.argv.slice(2);
const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const base = (flag("--base") ?? "http://localhost:3100").replace(/\/+$/, "");
const mpn = flag("--mpn") ?? "TMP117";
const key = process.env.KIT_DEMO_API_KEY ?? "";
if (!key) throw new Error("KIT_DEMO_API_KEY is not set (pnpm demo:customer writes it to .env.local)");
const client = createApiClient(key, base);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// The screen shows file names only; the driver source stays out of the fixture.
const slim = (run: KitRun): KitRun => ({ ...run, id: "", ledger: { ...run.ledger, debit_tx: null }, driver: run.driver && { files: run.driver.files.map((f) => ({ path: f.path, content: "" })) } });

async function record(mutate?: Mutation): Promise<ReplayRun> {
  const t0 = Date.now();
  const started = await client.start(mpn, mutate);
  if (!started.ok) throw new Error(`could not start: ${JSON.stringify(started)}`);
  const accepted_ms = Date.now() - t0;
  const frames: ReplayRun["frames"] = [];
  let last = "";
  for (;;) {
    const run = slim(await client.get(started.id));
    const text = JSON.stringify(run);
    if (text !== last) frames.push({ ms: Date.now() - t0, run });
    last = text;
    if (run.status === "done") break;
    await sleep(100);
  }
  const debit = (await client.ledger()).find((row) => row.item_id === started.id && row.kind === "debit");
  console.log(`${mpn}${mutate ? ` (${mutate})` : ""}: ${frames.at(-1)!.run.proven ? "proven" : "not proven"} in ${frames.at(-1)!.ms} ms, ${frames.length} frames`);
  return { recorded_at: new Date(t0).toISOString(), accepted_ms, credits: debit?.amount ?? 100, frames };
}

const stored = await client.stored!(mpn);
if (!stored) throw new Error(`no stored kit for ${mpn}`);
const pass = await record();
const fail = await record("flip-strap");
const fixture: ReplayFixture = { mpn, base, stored: slim(stored), balance: (await client.balance()) ?? 0, pass, fail };
writeFileSync("src/lib/ui/replayFixture.json", `${JSON.stringify(fixture, null, 1)}\n`);
console.log("wrote src/lib/ui/replayFixture.json");
