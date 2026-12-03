// From claims and offers to one status line. Nothing is "ok" or "risk" on a single distributor's word.
import { SEVERITY, mostSevere } from "./lifecycle";
import type { LifecycleClaim, Offer, PartStatus, StatusLifecycle, StatusVerdict } from "./types";

/** A stored copy older than this cannot stand for "today's" price or stock. */
export const OFFER_MAX_AGE_HOURS = 72;
/** An old "active" proves nothing today; a stored warning still counts, because parts rarely come back. */
export const ACTIVE_MAX_AGE_HOURS = 24 * 30;

const LABEL: Record<StatusLifecycle, string> = {
  active: "active",
  nrnd: "not recommended for new designs",
  last_time_buy: "last-time-buy",
  obsolete: "obsolete",
  unknown: "unknown",
};

const fresh = (age: number | null, limit: number) => age !== null && age <= limit;

export const asOf = (source: { via: string; as_of: string | null; fetched_at: string }) =>
  source.via === "live"
    ? `read live ${source.fetched_at}`
    : source.as_of
      ? `indexed copy, as of ${source.as_of}`
      : `indexed copy of unknown age, asked ${source.fetched_at}`;

export function usableClaims(claims: LifecycleClaim[]): LifecycleClaim[] {
  return claims.filter((claim) => claim.value !== "active" || fresh(claim.age_hours, ACTIVE_MAX_AGE_HOURS));
}

export function decideLifecycle(claims: LifecycleClaim[]): { value: StatusLifecycle; reasons: string[] } {
  const usable = usableClaims(claims);
  const reasons: string[] = [];
  const maker = usable.filter((c) => c.source === "manufacturer");
  const shops = new Map<string, LifecycleClaim>();
  for (const claim of usable.filter((c) => c.source !== "manufacturer")) {
    const held = shops.get(claim.source);
    if (!held || SEVERITY[claim.value] > SEVERITY[held.value]) shops.set(claim.source, claim);
  }
  const risky = [...shops.values()].filter((c) => c.value !== "active");
  const active = [...shops.values()].filter((c) => c.value === "active");
  const names = (list: LifecycleClaim[]) => list.map((c) => c.source).join(" and ");
  const say = (c: LifecycleClaim) => `one source says ${LABEL[c.value]}: ${c.source} ("${c.term}", ${asOf(c)})`;

  const worst = mostSevere(maker);
  if (worst) {
    if (worst.value === "active" && risky.length >= 2) {
      reasons.push(`conflict: the manufacturer says active, ${names(risky)} say otherwise`);
      return { value: "unknown", reasons };
    }
    reasons.push(`manufacturer says ${LABEL[worst.value]} ("${worst.term}", ${asOf(worst)})`);
    if (worst.value === "active") reasons.push(...risky.map(say));
    else {
      reasons.push(...risky.filter((c) => SEVERITY[c.value] > SEVERITY[worst.value]).map(say));
      if (active.length) reasons.push(`${names(active)} still list it as active`);
    }
    return { value: worst.value, reasons };
  }
  if (risky.length >= 2) {
    // The mildest of the agreeing warnings is what two sources actually support.
    const value = risky.reduce((a, b) => (SEVERITY[b.value] < SEVERITY[a.value] ? b : a)).value;
    reasons.push(`${names(risky)} agree: ${risky.map((c) => LABEL[c.value]).join(", ")}`);
    return { value, reasons };
  }
  if (risky.length === 1) {
    reasons.push(say(risky[0]));
    if (active.length) reasons.push(`${names(active)} list it as active; the manufacturer's word was not found`);
    return { value: "unknown", reasons };
  }
  if (active.length >= 2) {
    reasons.push(`${names(active)} agree: active`);
    return { value: "active", reasons };
  }
  if (active.length === 1) reasons.push(say(active[0]));
  else reasons.push("lifecycle not stated by the manufacturer or any distributor we could read");
  return { value: "unknown", reasons };
}

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Number((sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2).toFixed(4));
};

export interface Evidence {
  mpn: string;
  manufacturer: string | null;
  /** More than one manufacturer sells this number and none was asked for. */
  ambiguous: string[];
  claims: LifecycleClaim[];
  offers: Offer[];
  notes: string[];
}

export function decide(evidence: Evidence): Omit<PartStatus, "checked_at" | "keenable_cost_usd" | "latency_ms"> {
  const { mpn, manufacturer, ambiguous, claims, notes } = evidence;
  // Listings of different makers' parts must not be added up or averaged.
  const severalMakers = ambiguous.length > 1;
  const usable = severalMakers ? [] : evidence.offers;
  const offers = usable.filter((o) => fresh(o.age_hours, OFFER_MAX_AGE_HOURS));
  const old = usable.filter((o) => !offers.includes(o));
  const priced = offers.filter((o) => o.usd_qty1 !== null || o.usd_qty100 !== null);
  const stocked = offers.filter((o) => o.stock !== null);
  const total = stocked.length ? stocked.reduce((sum, o) => sum + o.stock!, 0) : null;
  const lifecycle = decideLifecycle(claims);
  const reasons = [...lifecycle.reasons];
  if (stocked.length) reasons.push(`stock: ${stocked.map((o) => `${o.source} ${o.stock} (${o.via})`).join(", ")}`);
  else reasons.push("stock not established");
  if (!priced.length) reasons.push("price not established");
  else if (priced.length === 1) reasons.push(`price from one source only: ${priced[0].source}`);
  if (old.length) reasons.push(`price and stock not used from old or undated copies: ${old.map((o) => o.source).join(", ")}`);
  reasons.push(...notes);

  const noStock = stocked.length >= 2 && total === 0;
  const doubted = usableClaims(claims).some((c) => c.value !== "active");
  const independent = new Set([...claims, ...offers].map((s) => s.source)).size;
  let verdict: StatusVerdict = "unknown";
  let headline: string;
  if (severalMakers) {
    reasons.unshift(`ambiguous: ${ambiguous.join(", ")} all use this number; give the manufacturer`);
    headline = "Unknown: several makers use this part number";
  } else if (lifecycle.value !== "active" && lifecycle.value !== "unknown") {
    verdict = "risk";
    headline = { nrnd: "Risk: not recommended for new designs", last_time_buy: "Risk: last-time-buy", obsolete: "Risk: obsolete" }[lifecycle.value];
  } else if (noStock) {
    verdict = "risk";
    headline = `Risk: no stock at ${stocked.length} distributors`;
    reasons.unshift(`no stock at ${stocked.map((o) => o.source).join(", ")}`);
  } else if (lifecycle.value === "active" && !doubted && manufacturer && total !== null && total > 0 && independent >= 2) {
    verdict = "ok";
    headline = `Active, ${total.toLocaleString("en-US")} in stock`;
  } else if (doubted) {
    headline = "Unknown: unconfirmed lifecycle warning";
  } else if (lifecycle.value === "active") {
    headline = "Unknown: active, but stock not proven";
  } else {
    headline = "Unknown: lifecycle not established";
  }

  return {
    mpn,
    manufacturer,
    lifecycle: { value: severalMakers ? "unknown" : lifecycle.value, sources: claims },
    price: {
      usd_qty1: median(priced.flatMap((o) => (o.usd_qty1 === null ? [] : [o.usd_qty1]))),
      usd_qty100: median(priced.flatMap((o) => (o.usd_qty100 === null ? [] : [o.usd_qty100]))),
      sources: priced,
    },
    stock: { total, by_source: stocked },
    verdict,
    headline,
    reasons,
  };
}
