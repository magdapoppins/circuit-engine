// Re-runs named parts as fresh kits, the way the fleet runner dispatches them (fresh, no stored drivers, the normal
// repair loop, the stored-facts eligibility rule applied offline), with the figure fallback switched on.
// usage: FIGURE_READER=on tsx scripts/niche.ts <state dir> <MPN> ... [--concurrency N]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { factsRefusal } from "../src/lib/kit/eligibility";
import { runKit } from "../src/lib/kit/kit";

async function main() {
  const args = process.argv.slice(2);
  const at = args.indexOf("--concurrency");
  const concurrency = at >= 0 ? Math.max(1, Number(args.splice(at, 2)[1]) || 1) : 3;
  const [state, ...parts] = args;
  if (!state || !parts.length) throw new Error("usage: niche.ts <state dir> <MPN> ... [--concurrency N]");
  const root = resolve(state);
  const queue = [...parts];
  const results: Record<string, unknown>[] = [];
  const save = () => writeFileSync(join(root, "results.json"), JSON.stringify(results, null, 1));
  mkdirSync(root, { recursive: true });
  await Promise.all(Array.from({ length: concurrency }, async () => {
    for (let mpn = queue.shift(); mpn; mpn = queue.shift()) {
      const started = Date.now();
      const lines: string[] = [];
      const dir = join(root, mpn.replace(/[^A-Za-z0-9._-]/g, "_"));
      mkdirSync(dir, { recursive: true });
      let row: Record<string, unknown>;
      try {
        const run = await runKit(mpn, { fresh: true, outRoot: join(dir, "kit"), log: (line) => lines.push(line) });
        const refusal = run.facts.driver ? await factsRefusal(run.facts.driver) : null;
        const figure = run.facts.circuit?.figure;
        row = {
          mpn, status: refusal ? "not_eligible" : run.proven ? "proven" : "not_proven", first_failing_gate: run.evidence.failed[0]?.gate ?? null,
          verdict: run.evidence.verdict, examples: { passed: run.gate.examples.passed, total: run.gate.examples.total, basis: run.gate.examples.basis ?? null },
          stopped_early: run.evidence.stopped_early ?? null, cannot_judge: run.evidence.cannot_judge ?? null,
          address_source: run.facts.circuit?.address_table.find((r) => r.source)?.source ?? null,
          figure: figure ? { pages: figure.pages, facts: figure.facts.map((f) => `${f.kind}${f.pin ? ` ${f.pin}` : ""} = ${f.value} (${f.votes.for} of ${f.votes.of}; ${f.source})`), unsettled: figure.unsettled, skipped: figure.skipped ?? null, usd: figure.estimated_usd } : null,
          repair_rounds: run.driver.evidence?.repair_rounds ?? null,
          rounds: run.driver.evidence?.rounds.map((r) => ({ round: r.round, examples: `${r.examples_passed}/${r.examples_total}`, checks_failed: r.checks_failed, fed_back: r.feedback ? r.feedback.split("\n").filter((l) => /datasheet value|FAILED: /.test(l)).slice(0, 4) : [] })) ?? [],
          mutation_score: run.evidence.strength ? { rejected: run.evidence.strength.mutation_score.rejected, planted: run.evidence.strength.mutation_score.planted } : null,
          datasheet_url: run.evidence.datasheet_url,
        };
      } catch (error) {
        row = { mpn, status: "error", error: String(error instanceof Error ? error.message : error).slice(0, 300) };
      }
      row.wall_seconds = Math.round((Date.now() - started) / 100) / 10;
      writeFileSync(join(dir, "kit.log"), lines.join("\n"));
      results.push(row);
      save();
      console.log(`${mpn}: ${row.status} (${row.wall_seconds} s) ${String(row.verdict ?? row.error ?? "").slice(0, 200)}`);
    }
  }));
}

main().catch((error) => { console.error((error as Error).message); process.exitCode = 1; });
