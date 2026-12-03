import fleet from "../../../docs/fleet/results.json";
import ina from "../../../docs/reader/verda-2026-12-03/INA219.json";
import opt from "../../../docs/reader/verda-2026-12-03/OPT4001.json";
import sht from "../../../docs/reader/verda-2026-12-03/SHT40.json";
import tmp from "../../../docs/reader/verda-2026-12-03/TMP117.json";
import verdaReceipt from "../../../docs/verda-receipts/TMP1075.json";
import busCpu from "../../../out/busmc/cpu.json";
import busGpu from "../../../out/busmc/gpu.json";
import busRerate from "../../../out/busmc/rerate-billion.json";
import busSpice from "../../../out/busmc/spice.json";
import results from "./results.json";

export { results, verdaReceipt };

export function sourceUrl(path: string, revision = results.reportRevision) {
  return `${results.repo}/blob/${revision}/${path}`;
}

export const fleetCounts = {
  total: fleet.rows.length,
  proven: fleet.rows.filter(row => row.status === "proven").length,
  notProven: fleet.rows.filter(row => row.status === "not_proven").length,
  refused: fleet.rows.filter(row => row.status === "not_eligible").length,
};

// Import the recorded files directly. The page renders counters, not fact or request payloads.
const readerSources = {
  TMP117: tmp,
  SHT40: sht,
  OPT4001: opt,
  INA219: ina,
};

export const readerRows = (Object.keys(results.reader.labels) as (keyof typeof readerSources)[]).map(part => {
  const { stats, blocking } = readerSources[part].block;
  return {
    part,
    requests: stats.requests,
    cached: stats.cached_requests,
    failed: stats.failed_requests,
    agreed: stats.settled.vote,
    byRun: stats.settled.run,
    disputed: stats.settled.unsettled,
    blocking: blocking.length,
    label: results.reader.labels[part],
  };
});

const fixtureGpu = busGpu.scenarios.find(scenario => scenario.id === results.busPhysics.fixtureId);
const fixtureCpu = busCpu.scenarios.find(scenario => scenario.id === results.busPhysics.fixtureId);
if (!fixtureGpu || !fixtureCpu) throw new Error("Missing recorded bus Monte Carlo fixture scenario");

const { percentScale, ohmPerKohm } = results.busPhysics;

export const busPhysics = {
  gpuName: busGpu.gpu.name,
  slurmJobGpu: busGpu.slurm_job_id,
  slurmJobRerate: busRerate.slurm_job_id,
  slurmJobSpice: busSpice.run.slurm_job_id,
  ngspiceVersion: busSpice.run.ngspice_version,
  fixtureDraws: fixtureGpu.board_draws,
  fixtureGpuSec: fixtureGpu.wall_seconds,
  fixtureCpuSec: fixtureCpu.wall_seconds,
  spicePassed: busSpice.run.counts.passed,
  spiceTotal: busSpice.run.counts.corners,
  spiceMaxRelPct: Math.max(...busSpice.corners.map(corner => corner.rise_ns.relative_error)) * percentScale,
  candidates: busRerate.candidates.map(candidate => ({
    nominalKOhm: candidate.nominal_ohm / ohmPerKohm,
    boardDraws: candidate.board_draws,
    fastPct: (candidate.counts.fast_rise_and_load / candidate.board_draws) * percentScale,
    minRiseNs: candidate.corners.min_rise.rise_ns,
    maxRiseNs: candidate.corners.max_rise.rise_ns,
    maxLoadMa: candidate.corners.max_sink_load.load_ma_at_0_4_v,
  })),
};
