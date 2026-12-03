// The status line of a kit: price, stock and lifecycle of one manufacturer part number, with where and when
// each value was read. Only derived values are returned, never page text.

export type StatusLifecycle = "active" | "nrnd" | "last_time_buy" | "obsolete" | "unknown";
export type StatusVerdict = "ok" | "risk" | "unknown";

/** Independent sellers; storefronts of one company share a name (Farnell, Newark and element14 are "farnell"). */
export type Distributor = "digikey" | "lcsc" | "tme" | "future" | "farnell" | "rs" | "mouser";

export interface SourceRef {
  source: Distributor | "manufacturer";
  url: string;
  /** When we asked Keenable. */
  fetched_at: string;
  /** "live": read from the site for this request. "index": Keenable's stored copy. */
  via: "live" | "index";
  /** Upper bound on the copy's age; null when the age of a stored copy is not known. */
  age_hours: number | null;
  /** The newest moment the copy can be dated to; null when unknown. */
  as_of: string | null;
}

export interface LifecycleClaim extends SourceRef {
  value: Exclude<StatusLifecycle, "unknown">;
  /** The source's own status term. */
  term: string;
}

export interface Offer extends SourceRef {
  source: Distributor;
  usd_qty1: number | null;
  usd_qty100: number | null;
  stock: number | null;
}

export interface PartStatus {
  mpn: string;
  manufacturer: string | null;
  lifecycle: { value: StatusLifecycle; sources: LifecycleClaim[] };
  price: { usd_qty1: number | null; usd_qty100: number | null; sources: Offer[] };
  stock: { total: number | null; by_source: Offer[] };
  verdict: StatusVerdict;
  headline: string;
  reasons: string[];
  checked_at: string;
  keenable_cost_usd: number;
  latency_ms: number;
}
