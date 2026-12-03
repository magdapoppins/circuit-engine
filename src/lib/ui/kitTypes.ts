// Shapes the kit screen draws. The wire format is turned into these in kitClient.ts (normalizeRun), so a
// change in the API is a change in that one file.
import type { KitProvenance } from "../kit/provenance";

export type Mutation = "no-pullups" | "flip-strap" | "swap-bus";
/** The three break buttons, in demo order. `note` is printed on the button. */
export const MUTATIONS: { id: Mutation; key: string; label: string; note: string; hint: string }[] = [
  { id: "flip-strap", key: "1", label: "Flip address pin", note: "move the address strap", hint: "one address strap goes to the other rail; the firmware keeps its address" },
  { id: "swap-bus", key: "2", label: "Swap SDA/SCL", note: "swap data and clock", hint: "data and clock trade places at the part" },
  { id: "no-pullups", key: "3", label: "Remove pull-ups", note: "remove bus resistors", hint: "SDA and SCL lose their resistors to 3V3" },
];

export type FactState = "agreed" | "disputed";
export interface KitFact {
  name: string;
  value: string;
  source_url: string | null;
  /** Page in the source document, when the API or the URL (#page=) gives one. */
  page: number | null;
  state: FactState;
}

/** Lifecycle only: price and stock are not shown on this screen. */
export interface StatusLine {
  lifecycle: string | null;
  as_of: string | null;
  /** A note about the kit itself: "Kit generated earlier (stored); every run of it is live." */
  text: string | null;
}

export type GateKey = "compile" | "checks" | "firstContact" | "examples";
/** `group` splits the lamps into what is checked without running anything and the paid run itself. */
export const GATES: { key: GateKey; group: "static" | "run"; label: string; sub: string }[] = [
  { key: "compile", group: "static", label: "Compiles for ESP32 (PlatformIO)", sub: "the generated driver and its sketch, built for esp32dev" },
  { key: "checks", group: "static", label: "Circuit checks", sub: "datasheet-consistency checks" },
  { key: "firstContact", group: "run", label: "First contact", sub: "the sketch reaches the sensor model on this circuit's bus" },
  { key: "examples", group: "run", label: "Datasheet examples", sub: "the datasheet's own worked examples" },
];
export type GateState = "pending" | "pass" | "fail";
export interface GateStep {
  state: GateState;
  detail: string;
}

/** One I2C transaction of the run. */
export interface TraceLine {
  dir: "W" | "R";
  address: number;
  ack: boolean;
  /** Data bytes as hex pairs, "0C 80"; empty for an address-only transaction. */
  bytes: string;
  /** What the bytes are, when we can say: "datasheet: 25 °C". */
  note: string | null;
}

/** What actually executed. Shown beside every verdict. */
export type ProofLevel = "host-model" | "compiled-only";

/** Where the stored kit's facts came from: real numbers of this kit only. */
export interface KitSource {
  /** Facts two readings of the datasheet agreed on / disagreed on (driver and circuit together). */
  agreed: number | null;
  disputed: number | null;
  /** When the datasheet was fetched and read (ISO). */
  read_at: string | null;
  url: string | null;
  revision: string | null;
  /** When the PlatformIO build of the stored driver finished (ISO). */
  built_at: string | null;
  /** The stored driver's own verdict line and its example count. */
  verdict: string | null;
  examples: { passed: number; total: number } | null;
  /** A Keenable monitor is registered for this kit's source. */
  watched: boolean;
}

/** GET /api/v1/history: what Keenable Time Machine captures of the maker's page said, as we read them. */
export interface PartHistory {
  product_url: string | null;
  captures: { date: string; lifecycle: string | null; revision: string | null }[];
}

/** Parts with a stored kit on the demo server, offered beside the part box. `dated` is the datasheet's own date line. */
export const DEMO_PARTS: { mpn: string; dated: string }[] = [
  { mpn: "TMP117", dated: "2018 part" },
  { mpn: "TMP1075", dated: "2018 part, rev. Jun 2024" },
];

/** The circuit as run, as far as the drawing needs it (a subset of the API's circuit JSON). */
export interface CircuitModel {
  mpn: string;
  pins: { number: string; name: string; role: string; net: string | null }[];
  passives: { ref: string; purpose: "pullup" | "decoupling"; value: number; a: string; b: string }[];
  rail: { net: string; voltage: number };
  ground: string;
  sda: { gpio: number; net: string };
  scl: { gpio: number; net: string };
  /** Address pin -> the level it is tied to, for the address this circuit selects. */
  straps: { pin: string; level: string }[];
  /** The 7-bit address the straps select; null when the datasheet's table has no such row. */
  address: number | null;
  /** The address the firmware calls and the strap levels that address needs; null when unknown. */
  firmware: { address: number; straps: Record<string, string> | null } | null;
}

export interface KitRun {
  id: string;
  status: "running" | "done";
  stage: string;
  mpn: string;
  mutate: Mutation | null;
  facts: KitFact[];
  status_line: StatusLine | null;
  /** `model` is drawn large by the screen; `svg` (the API's own drawing) is the fallback. */
  circuit: { svg: string | null; ato: string; model: CircuitModel | null } | null;
  driver: { files: { path: string; content: string }[] } | null;
  provenance?: KitProvenance;
  gate: Record<GateKey, GateStep>;
  trace: TraceLine[];
  /** null = the API did not say and we could not tell. */
  proof_level: ProofLevel | null;
  log: string[];
  reading: string | null;
  /** The raw word behind `reading`, "0x0010", when the trace shows it. */
  reading_raw?: string | null;
  /** Datasheet examples the run reproduced, of how many. */
  examples?: { passed: number; total: number; /** What the pass rests on, e.g. "1 datasheet example + formula check". */ basis?: string } | null;
  /** Stored kits only: where the facts came from. */
  source?: KitSource | null;
  /** null until the run is done. */
  proven: boolean | null;
  reason: string | null;
  /** What a "break it" run changed in the circuit, in the API's words. */
  changed?: string | null;
  /** Date of the run as the API states it (YYYY-MM-DD). */
  date: string | null;
  ledger: { debit_tx: string | null; reverse_tx?: string | null; credits?: number | null; reversed: boolean; balance: number | null };
}

export interface PaymentRequired {
  required: number | null;
  balance: number | null;
  checkout_url: string | null;
  message: string;
}

export type StartResult =
  | { ok: true; id: string }
  | { ok: false; kind: "payment_required"; payment: PaymentRequired }
  | { ok: false; kind: "error"; message: string };

/** One row of GET /api/v1/ledger, as far as the screen needs it. */
export interface LedgerRow {
  id: string;
  item_id: string | null;
  kind: "debit" | "reverse" | "topup";
  amount: number;
  /** The amount in euros as the ledger states it; null when the API did not send it. */
  amount_eur?: number | null;
  creem_tx_id: string | null;
  creem_event_id?: string | null;
  creem_checkout_id?: string | null;
  creem_event_type?: string | null;
  created_at: string;
  label: string;
  /** A reversal: the id of the debit row it returns, when the API links them. */
  reversal_of: string | null;
  /** A reversal: our reason for it. */
  reason: string | null;
}

export interface KitClient {
  mock: boolean;
  /** Replay mode: when the runs being replayed were recorded (ISO time). */
  recordedAt?: string;
  start(mpn: string, mutate?: Mutation): Promise<StartResult>;
  get(id: string): Promise<KitRun>;
  balance(signal?: AbortSignal): Promise<number | null>;
  ledger(signal?: AbortSignal): Promise<LedgerRow[]>;
  /** The kit stored for this part (facts, drawing, driver), for the idle screen; null when none is stored. */
  stored?(mpn: string): Promise<KitRun | null>;
  /** Page history of the maker's product page (Keenable Time Machine); null when there is none. */
  history?(mpn: string): Promise<PartHistory | null>;
  /** Mock mode only: stands in for a paid CREEM checkout. */
  simulateTopUp?(): void;
}
