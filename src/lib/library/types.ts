// The library's read model: one Part per part number FirstAck knows. Types only (safe to import in the browser).
// Built by read.ts from the kit store (out/kit/**), the repo's stored kits and recorded runs, and the ledger.

export const PART_STATUSES = ["proven", "not proven", "cannot judge", "not run"] as const;
/**
 * proven: the last kit gate run passed (firmware and wiring agree with the datasheet in simulation).
 * not proven: a run ended without proof. cannot judge: refused before a run (no worked example, not I2C).
 * not run: a kit is stored but no gate run is recorded for it.
 */
export type PartStatus = (typeof PART_STATUSES)[number];

/** How a fact was agreed: two readings (or a vote) agree, the executed run decided between readings, or it is disputed and unused. */
export type Agreement = "votes" | "settled by run" | "disputed";

export interface FactSource {
  /** The document the fact was read from (the manufacturer's datasheet). null: not recorded. */
  url: string | null;
  /** Page in that document when a reading recorded one. */
  page: number | null;
  /** The printed row or sentence when the reading kept one (worked examples). */
  section: string | null;
  revision: string | null;
  fetched_at: string | null;
}

export type FactGroup = "bus" | "supply" | "timing" | "registers" | "commands" | "measurement" | "examples" | "pins" | "circuit" | "disputed";

export interface PartFact {
  /** Stable key, used to address a fact in a correction proposal. */
  key: string;
  group: FactGroup;
  label: string;
  /** The value as shown. */
  value: string;
  unit: string | null;
  source: FactSource;
  agreed: Agreement;
  /** In words: "2 readings agree", "readings differ: A | B", "the run reproduced it". */
  agreed_detail: string;
  /** For a disputed fact: every value a reading reported. */
  seen?: string[];
  /** True when a correction to this fact can be put to a sandboxed gate run. */
  correctable: boolean;
}

export interface PartFile {
  path: string;
  bytes: number;
}

export interface GatePartView {
  name: "compile" | "checks" | "first contact" | "examples";
  pass: boolean;
  reason: string;
}

export interface BusTransaction {
  direction: "W" | "R";
  address: string;
  ack: boolean;
  bytes: string;
}

export interface PartGate {
  proven: boolean;
  verdict: string;
  /** Date of the run (YYYY-MM-DD) or its timestamp. */
  date: string | null;
  /** Where this record comes from, in words. */
  origin: string;
  parts: GatePartView[];
  /** Address the part answered at on the circuit's bus. */
  address: string | null;
  examples: { passed: number; total: number } | null;
  /** Bus trace of this run when it passed first contact (simulated bus). */
  trace: BusTransaction[];
  /** What was simulated, in the wording we may claim. */
  simulated: string;
}

export interface PartMutationScore {
  rejected: number;
  planted: number;
  survivors: { fault: string; why_it_survived: string }[];
  origin: string;
}

export interface LedgerRowView {
  kind: "debit" | "reverse";
  amount: number;
  creem_tx_id: string | null;
  at: string;
}

export interface PartRun {
  id: string;
  at: string | null;
  /** kit: a customer's kit run (ledger). fleet / driver: a recorded batch run in the repo, no customer. */
  kind: "kit" | "fleet" | "driver";
  outcome: "proven" | "not proven" | "cannot judge" | "running" | "error";
  detail: string;
  /** "charged 100 on pass", "reversed: <reason>", "not charged: batch run without a customer". */
  credit_line: string;
  ledger: LedgerRowView[];
}

export interface ProposalRecheck {
  at: string;
  /** still passes / no longer passes / cannot judge (the gate could not run or does not exercise this fact). */
  outcome: "still passes" | "no longer passes" | "cannot judge";
  detail: string;
  /** The stored kit's own result in the same sandbox, without the correction. */
  baseline: { proven: boolean; verdict: string } | null;
  corrected: { proven: boolean; verdict: string; examples: { passed: number; total: number } | null } | null;
}

export interface Proposal {
  id: string;
  mpn: string;
  fact_key: string;
  /** The agreed value when the proposal was made. */
  current: string;
  proposed: string;
  source_url: string;
  page: string | null;
  note: string | null;
  created_at: string;
  /** Always "proposed": a proposal never changes the agreed facts. */
  status: "proposed";
  recheck: ProposalRecheck | null;
}

export interface PartPrice {
  /** A generated kit: charged only on a pass. */
  kit: { credits: number; eur: number };
  /** A check of your own netlist and firmware with this part: charged only on a pass. */
  check: { credits: number; eur: number };
}

/** One row of the catalogue. */
export interface PartSummary {
  mpn: string;
  maker: string | null;
  category: string;
  /** Quantities it measures, from our reading of the datasheet. Empty: no reading stored. */
  measures: string[];
  status: PartStatus;
  status_reason: string;
  /** I2C address(es), hex. */
  addresses: string[];
  /** The address the stored circuit selects, with its straps. */
  address: string | null;
  has_kit: boolean;
  price: PartPrice;
  datasheet: { url: string | null; revision: string | null; fetched_at: string | null };
  mutation_score: { rejected: number; planted: number } | null;
  runs: number;
}

export interface Part extends PartSummary {
  /** Where the kit or record was found: "kit store", "repo: <path>", "run record: <path>". */
  origins: string[];
  facts: PartFact[];
  facts_count: { agreed: number; disputed: number };
  driver: { files: PartFile[]; released: boolean; note: string };
  circuit: { svg: string | null; straps: string | null; has_source: boolean } | null;
  gate: PartGate | null;
  /** Most recent passing bus trace available from the kit store or the viewer's run history. */
  last_pass_trace?: BusTransaction[];
  mutation: PartMutationScore | null;
  run_history: PartRun[];
  proposals: Proposal[];
  links: { download: string; check: string; api: string };
}
