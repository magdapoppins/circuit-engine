// The reading wall: types shared by the reader modules and by the result block shown on the screen and API.

export type PageKind = "address" | "register_map" | "formula" | "examples" | "timing" | "application" | "pinout" | "front" | "other";

export interface ChosenPage {
  /** 1-based page number in the PDF. */
  n: number;
  /** What the text layer suggests the page carries, strongest first. */
  kinds: PageKind[];
  score: number;
  /** Text-layer score per kind. */
  kind_scores?: Partial<Record<PageKind, number>>;
  /** Rendered PNG on this machine. Never returned to a customer. */
  png: string;
}

export interface PageImage {
  n: number;
  png: string;
}

export interface Usage {
  image_tokens?: number;
  prompt_tokens: number;
  completion_tokens: number;
  seconds: number;
}

/** One vision model behind one endpoint. `read` is one independent reading of the given pages. */
export interface VisionBackend {
  /** "openai" (any OpenAI-compatible endpoint, e.g. vLLM on a GPU box) or "cli" (the hosted stand-in). */
  kind: "openai" | "cli";
  /** What results and documents call this backend. The stand-in always says it is not GPU work. */
  label: string;
  model: string;
  read(pageImages: PageImage[], question: string, schema: Record<string, unknown>, options?: { reading?: number }): Promise<{ facts: Record<string, unknown>; usage: Usage }>;
}

export const STAND_IN_LABEL = 'stand-in (hosted model), not GPU';

export type SettledBy = "vote" | "run" | "unsettled";

export interface Candidate {
  /** Comparable form of the value (what the vote counts). */
  value: string;
  /** Reading ids that reported it, e.g. "text#1", "claude-sonnet-5-5#2". */
  supporters: string[];
  /** Set when the run judged this candidate. */
  run?: { examples_passed: number; examples_total: number; verdict: "reproduces" | "fails" | "no verdict"; detail: string };
}

export interface ReadingFact {
  /** Fact key of the text pipeline (addr:0x48, meas:reg0x00@0, crc ...), prefixed "circuit." for circuit facts. */
  name: string;
  /** The value kept, in comparable form; null when unsettled. */
  value: string | null;
  settled_by: SettledBy;
  /** Supporters of the kept value / readings that reported the fact at all. */
  votes: { for: number; of: number };
  candidates?: Candidate[];
  /** For settled_by "run": the worked example(s) that decided it. */
  decided_by?: string;
  /** Datasheet page the vision readings point at; null when only text readings reported it. */
  page: number | null;
  /** True when this fact goes into generated code and so can be put to a run. */
  feeds_code: boolean;
}

export type CellState = "not shown" | "read" | "agrees" | "differs" | "failed";

export type Provider = "verda-inference" | "verda-gpu" | "openai-compatible" | "stand-in";

export interface ReadingBlock {
  backend: string;
  /** Where the readings ran. "stand-in" is a hosted model used for development, never GPU work of ours. */
  provider: Provider;
  /** Code facts the readings contradict each other on and no run settled. Not empty: the kit must not be called proven. */
  blocking: string[];
  models: string[];
  mode: "vision" | "both";
  source_url: string;
  pages: { n: number; kind: PageKind }[];
  /** Independent vision readings: K per model times M models. */
  readings: number;
  /** One cell per chosen page and reading. */
  grid: { page: number; reading: string; state: CellState }[];
  facts: ReadingFact[];
  stats: {
    pages: number;
    pages_in_document: number;
    readings: number;
    requests: number;
    cached_requests: number;
    failed_requests: number;
    image_tokens: number | null;
    prompt_tokens: number;
    completion_tokens: number;
    /** (prompt + completion tokens) of the fresh requests / wall-clock seconds they took together. */
    tokens_per_second: number | null;
    /** Page images read per wall-clock second by the fresh requests. */
    page_images_per_second: number | null;
    seconds: number;
    /** Operator's description of the hardware behind READER_BASE_URL (READER_GPU). Never set for the stand-in. */
    gpu?: string;
    settled: { vote: number; run: number; unsettled: number };
    judge_runs: number;
  };
  note?: string;
}
