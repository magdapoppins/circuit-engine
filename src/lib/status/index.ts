// The status line of a kit (docs/VISION.md): getStatus(mpn, {manufacturer}).
import { cacheKey, cached, remember } from "./cache";
import { Session } from "./client";
import { SHOPS, readManufacturer, readShop, shopEvidence } from "./discover";
import { canonicalMaker } from "./match";
import type { PartStatus } from "./types";
import { decide } from "./verdict";

export type * from "./types";

export interface StatusOptions {
  manufacturer?: string;
  /** Ignore the 15-minute cache. */
  fresh?: boolean;
}

const running = new Map<string, Promise<PartStatus>>();

async function lookUp(mpn: string, asked: string | null): Promise<PartStatus> {
  const started = Date.now();
  const session = new Session();
  const early = asked ? readManufacturer(session, mpn, asked) : null;
  const shops = await Promise.all(SHOPS.map((shop) => readShop(session, shop, mpn, asked)));
  const found = shops.flatMap((s) => (s.found ? [s.found] : []));

  // Without a manufacturer the shops must agree on one.
  const makers = new Map<string, string>();
  for (const f of found) if (f.listing.manufacturer) makers.set(canonicalMaker(f.listing.manufacturer), f.listing.manufacturer);
  const ambiguous = !asked && makers.size > 1 ? [...makers.values()] : [];
  const inferred = !asked && makers.size === 1 && found.filter((f) => f.listing.manufacturer).length >= 2 ? [...makers.values()][0] : null;
  const manufacturer = asked ?? inferred;
  const makerClaims = early ? await early : inferred ? await readManufacturer(session, mpn, inferred) : [];

  if (session.calls > 0 && session.failures === session.calls) throw new Error(`Keenable unavailable: ${session.errors[0]}`);

  const evidence = found.map(shopEvidence);
  const notes = [...new Set(shops.flatMap((s) => s.rejected))].slice(0, 6);
  if (!asked) notes.push(inferred ? `manufacturer not given; ${inferred} taken from the listings` : "manufacturer not given and not established");
  if (session.failures) notes.push(`${session.failures} of ${session.calls} Keenable requests failed`);

  const decided = decide({
    mpn,
    manufacturer,
    ambiguous,
    claims: [...makerClaims, ...evidence.flatMap((e) => (e.claim ? [e.claim] : []))],
    offers: evidence.flatMap((e) => (e.offer ? [e.offer] : [])),
    notes,
  });
  return {
    ...decided,
    checked_at: new Date().toISOString(),
    keenable_cost_usd: Number(session.cost.toFixed(4)),
    latency_ms: Date.now() - started,
  };
}

/** Today's price, stock and lifecycle of one orderable part number. Cached per part for 15 minutes. */
export async function getStatus(mpn: string, options: StatusOptions = {}): Promise<PartStatus> {
  const part = mpn.trim();
  const manufacturer = options.manufacturer?.trim() || null;
  const key = cacheKey(part, manufacturer);
  const hit = options.fresh ? null : cached(key);
  if (hit) return { ...hit, keenable_cost_usd: 0, latency_ms: 0 };
  let job = running.get(key);
  if (!job) {
    job = lookUp(part, manufacturer)
      .then((status) => {
        remember(key, status);
        return status;
      })
      .finally(() => running.delete(key));
    running.set(key, job);
  }
  return job;
}
