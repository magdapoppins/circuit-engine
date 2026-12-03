// Shapes of the public API (docs/api.md).

export type ItemKind = "check" | "driver" | "demo" | "kit";
export type ItemStatus = "pending" | "running" | "done" | "failed";
export type VerdictStatus = "ok" | "risk" | "unknown";
export type Lifecycle = "active" | "nrnd" | "eol" | "obsolete" | "unknown";

export interface Source {
  url: string;
  fetched_at: string;
  fields: Record<string, unknown>;
}

export interface Verdict {
  status: VerdictStatus;
  price: { amount: number; currency: string; per_qty: number } | null;
  stock: { in_stock: boolean; quantity: number | null } | null;
  lifecycle: Lifecycle;
  reasons: string[];
  sources: Source[];
  charged: boolean;
}

export interface DriverResult {
  target: string;
  compiled: boolean;
  compile_log: string;
  files: { path: string; content: string }[];
}

export interface Item {
  id: string;
  kind: ItemKind;
  status: ItemStatus;
  input: Record<string, unknown>;
  verdict: Verdict | null;
  driver?: DriverResult | null;
  created_at: string;
}

export interface LedgerEntry {
  id: string;
  item_id: string | null;
  kind: "debit" | "reverse" | "topup";
  amount: number;
  creem_tx_id: string | null;
  created_at: string;
  /** What the entry paid for; null for a topup. */
  item: { kind: ItemKind; status: ItemStatus; input: Record<string, unknown> } | null;
}
