import gpuReceipt from "../../../out/busmc/gpu.json";
import inputs from "../../../scripts/busmc/inputs.json";
import type { DesignInput, Fingerprint } from "./hash";

export interface BusMcAdvisory {
  kind: "advisory";
  model: "ideal_rc";
  fixture: "order_fixture";
  note: string;
  pullup_ohm: number;
  draws: number;
  rise_ns: { min: number; max: number };
  max_load_ma_at_0_4_v: number;
  modes: { standard: number; fast: number; fast_plus: number };
  receipt: { path: string; job_id: string; backend: string; node: string };
}

// sha256(normaliseNetlist(fixture text)); see docs/orderkey.md for the derivation command.
const FIXTURE_NETLIST = "d01e792952bf0cbca085ec62f030e6cd81d305f62ead5d488147562ca490ed2e";
const FIXTURE = "order_fixture";
const scenario = gpuReceipt.scenarios.find(({ id }) => id === FIXTURE);

/** Only after an Order key check runs. An omitted MCU reference lets the check autodetect the fixture's U2. */
export function fixtureElectrical(
  fp: Pick<Fingerprint, "netlist">,
  { parts, mcu }: Pick<DesignInput, "parts" | "mcu">,
): BusMcAdvisory | undefined {
  if (!scenario || fp.netlist !== FIXTURE_NETLIST || (mcu !== undefined && mcu !== "U2")) return;
  if (parts.length !== 1 || parts[0].ref !== "U3" || !["TMP1075", "TMP1075DR"].includes(parts[0].mpn.trim().toUpperCase())) return;

  const { counts, corners } = scenario;
  const { rail, pullup, trace } = inputs;
  return {
    kind: "advisory",
    model: "ideal_rc",
    fixture: FIXTURE,
    note: `Fixture-only ideal RC model: ${rail.nominal_v} V ±${rail.tolerance_fraction * 100}%, pull-ups assumed ±${pullup.tolerance_fraction * 100}%, trace estimated ${trace.length_cm_range.join("–")} cm at ${trace.pf_per_cm_range.join("–")} pF/cm; pin capacitances use datasheet typicals with assumed ±50% spread. Internal pulls and the firmware clock are ignored. Mode counts are draws meeting modeled rise-and-load thresholds on both lines, not fabrication yield. Fast-mode Plus (Fm+) is unsupported; there is no loaded MCU VOL guarantee.`,
    pullup_ohm: pullup.nominal_ohm,
    draws: scenario.board_draws,
    rise_ns: { min: corners.min_rise.rise_ns, max: corners.max_rise.rise_ns },
    max_load_ma_at_0_4_v: corners.max_sink_load.load_ma_at_0_4_v,
    modes: { standard: counts.standard_rise_and_load, fast: counts.fast_rise_and_load, fast_plus: counts.fast_plus_rise_and_load },
    receipt: { path: "out/busmc/gpu.json", job_id: gpuReceipt.slurm_job_id, backend: gpuReceipt.backend, node: gpuReceipt.node },
  };
}
