import ina219 from "../../../docs/reader/verda-2026-12-03/INA219.json";
import opt4001 from "../../../docs/reader/verda-2026-12-03/OPT4001.json";
import sht40 from "../../../docs/reader/verda-2026-12-03/SHT40.json";
import tmp117 from "../../../docs/reader/verda-2026-12-03/TMP117.json";

export type GeneratorReceipt = {
  provider: string;
  model: string;
  seconds: number;
  tokens_in?: number;
  tokens_out?: number;
  tokens?: number;
};

export type RecordedReaderReceipt = {
  provider: "Verda";
  mode: "recorded";
  href: "/reader";
  models: string[];
  source_url: string;
  seconds: number;
  tokens?: number;
};

export type KitProvenance = {
  generator?: GeneratorReceipt;
  reader?: RecordedReaderReceipt;
};

const recordings = [
  { mpn: "INA219", recording: ina219 },
  { mpn: "OPT4001", recording: opt4001 },
  { mpn: "SHT40", recording: sht40 },
  { mpn: "TMP117", recording: tmp117 },
];

/** A matching historical reading, not evidence that the reader ran for this kit. */
export function recordedReaderFor(
  mpn: string,
  datasheetUrl: string | null | undefined,
): RecordedReaderReceipt | undefined {
  const entry = recordings.find((entry) => entry.mpn === mpn);
  if (!entry) return;

  const { block, audit } = entry.recording;
  if (
    block.source_url !== datasheetUrl ||
    block.provider !== "verda-inference" ||
    !audit.requests.some(({ ok }) => ok === true)
  ) return;

  const { seconds, prompt_tokens, completion_tokens } = block.stats;
  return {
    provider: "Verda",
    mode: "recorded",
    href: "/reader",
    models: [...block.models],
    source_url: block.source_url,
    seconds,
    tokens: prompt_tokens + completion_tokens,
  };
}
