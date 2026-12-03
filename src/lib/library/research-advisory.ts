import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const path = "out/busmc/rerate-billion.json";
const rise = z.object({ rise_ns: z.number().nonnegative() });
const receiptSchema = z.object({
  slurm_job_id: z.string().regex(/^\d+$/),
  scenarios: z.array(z.object({ id: z.string() })),
  candidates: z.array(z.object({
    nominal_ohm: z.number().positive(),
    board_draws: z.number().int().positive(),
    counts: z.object({ fast_rise_and_load: z.number().int().nonnegative() }),
    corners: z.object({ min_rise: rise, max_rise: rise }),
  })),
});

/** A recorded result for one named, different design, never a recommendation for the caller's board. */
export function readResearchAdvisory(mpn: string, root = process.cwd()) {
  if (mpn !== "TMP1075") return;
  try {
    const parsed = receiptSchema.safeParse(JSON.parse(readFileSync(join(root, path), "utf8")));
    if (!parsed.success || parsed.data.scenarios.length !== 1 || parsed.data.scenarios[0].id !== "order_fixture") return;
    const { slurm_job_id, candidates } = parsed.data;
    const candidate = candidates.find(({ nominal_ohm, board_draws, counts, corners }) => nominal_ohm === 3900 &&
      counts.fast_rise_and_load === board_draws && corners.min_rise.rise_ns >= 20 && corners.max_rise.rise_ns <= 300);
    if (!candidate) return;
    return {
      label: "advisory: datasheet typicals + assumed routing",
      design: "order_fixture: TMP1075DR + ESP32-C3-WROOM-02 (not the ESP32 kit draft or your board)",
      speed_mode: "Fast-mode (400 kHz)",
      recommended_pullup_ohm: candidate.nominal_ohm,
      fast_rise_and_load_draws: candidate.counts.fast_rise_and_load,
      draws: candidate.board_draws,
      worst_rise_ns: candidate.corners.max_rise.rise_ns,
      rail_v: 3.3,
      note: "Candidate to prototype on that fixture only. Measure edges and loaded low level on a prototype. Not a pass criterion, fabrication yield or a hardware result.",
      source: "docs/bus-montecarlo.md",
      receipt: { path, slurm_job_id },
    };
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}
