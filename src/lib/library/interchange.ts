// Interchangeable parts: for one library part, the other parts that could take its place, compared on the datasheet
// facts FirstAck already stores (bus, addresses, supply range, package, pin map, registers or commands), and where
// each alternative is sold. A comparison of facts, not a run: nothing here claims the board or firmware works.

import type { Part, PartFact } from "@/lib/library/types";
import type { PartStatus, StatusLifecycle } from "@/lib/status/types";

/**
 * drop-in: same package and pin map, a shared I2C address, compatible supply and the same registers or commands.
 * footprint: fits the same footprint and address, but the firmware differs (registers or commands do not match).
 * functional: measures the same thing on the same bus, with a different footprint or address.
 */
export const LEVELS = ["drop-in", "footprint", "functional"] as const;
export type Level = (typeof LEVELS)[number];

export type CheckResult = "match" | "differs" | "unknown";
export interface Check {
  name: "measures" | "protocol" | "address" | "supply" | "package" | "pins" | "firmware";
  result: CheckResult;
  detail: string;
}

export interface Offer {
  source: string;
  url: string;
  usd_qty1: number | null;
  usd_qty100: number | null;
  stock: number | null;
  fetched_at: string;
}

export interface Alternative {
  mpn: string;
  maker: string | null;
  level: Level;
  checks: Check[];
  /** The alternative's own library status (proven, not proven, ...), so a buyer sees whether we ran it. */
  status: Part["status"];
  basis: string;
  /** Where it is sold and for what, when offers were asked for; derived values with their source links only. */
  offers?: { lifecycle: StatusLifecycle; verdict: PartStatus["verdict"]; sources: Offer[] } | { error: string };
}

export const BASIS = "Compared on datasheet facts; not run. A drop-in here means the facts agree, not that a board was built.";

const facts = (part: Part) => new Map(part.facts.filter((fact) => fact.agreed !== "disputed").map((fact) => [fact.key, fact] as const));
const norm = (value: string) => value.trim().toUpperCase().replace(/\s+/g, " ");
const number = (fact: PartFact | undefined) => {
  const n = fact ? Number.parseFloat(fact.value) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};
const keysWith = (map: Map<string, PartFact>, prefix: string) => new Set([...map.keys()].filter((key) => key.startsWith(prefix)));
const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

/** Compare part b as a replacement for part a. null: b is not an alternative (different measurement or bus). */
export function compareParts(a: Part, b: Part): { level: Level; checks: Check[] } | null {
  const fa = facts(a);
  const fb = facts(b);
  const checks: Check[] = [];

  // Same primary purpose: an IMU that also reports temperature is not a temperature sensor's alternative.
  const measured = a.category === b.category ? a.measures.filter((m) => b.measures.includes(m)) : [];
  checks.push(measured.length
    ? { name: "measures", result: "match", detail: `both ${a.category} sensors measuring ${measured.join(", ")}` }
    : { name: "measures", result: a.measures.length && b.measures.length ? "differs" : "unknown", detail: `no shared measurement in the same category (${a.category} / ${b.category})` });
  if (!measured.length) return null;

  const pa = fa.get("protocol")?.value ?? fa.get("bus")?.value;
  const pb = fb.get("protocol")?.value ?? fb.get("bus")?.value;
  const protocol: CheckResult = pa && pb ? (norm(pa) === norm(pb) ? "match" : "differs") : "unknown";
  checks.push({ name: "protocol", result: protocol, detail: pa && pb ? `${pa} / ${pb}` : "bus protocol not stored for both" });
  if (protocol === "differs") return null;

  const shared = a.addresses.filter((x) => b.addresses.map(norm).includes(norm(x)));
  const address: CheckResult = a.addresses.length && b.addresses.length ? (shared.length ? "match" : "differs") : "unknown";
  checks.push({ name: "address", result: address, detail: shared.length ? `shared I2C address ${shared.join(", ")}` : address === "differs" ? `${a.addresses.join(", ")} / ${b.addresses.join(", ")}` : "addresses not stored for both" });

  const [aMin, aMax, bMin, bMax] = [fa.get("supply:min"), fa.get("supply:max"), fb.get("supply:min"), fb.get("supply:max")].map(number);
  const supply: CheckResult = aMin === null || aMax === null || bMin === null || bMax === null
    ? "unknown"
    : Math.max(aMin, bMin) <= Math.min(aMax, bMax) ? "match" : "differs";
  checks.push({ name: "supply", result: supply, detail: supply === "unknown" ? "supply range not stored for both" : `${aMin}–${aMax} V / ${bMin}–${bMax} V` });

  const ka = fa.get("circuit:package")?.value;
  const kb = fb.get("circuit:package")?.value;
  const pkg: CheckResult = ka && kb ? (norm(ka) === norm(kb) ? "match" : "differs") : "unknown";
  checks.push({ name: "package", result: pkg, detail: ka && kb ? `${ka} / ${kb}` : "package not stored for both" });

  const pinsA = keysWith(fa, "pin:");
  const pinsB = keysWith(fb, "pin:");
  const pins: CheckResult = pinsA.size && pinsB.size
    ? sameSet(pinsA, pinsB) && [...pinsA].every((key) => norm(fa.get(key)!.value) === norm(fb.get(key)!.value)) ? "match" : "differs"
    : "unknown";
  checks.push({ name: "pins", result: pins, detail: pins === "unknown" ? "pin map not stored for both" : pins === "match" ? `same ${pinsA.size}-pin map` : "pin maps differ" });

  const regs = [keysWith(fa, "reg:"), keysWith(fb, "reg:")];
  const cmds = [keysWith(fa, "cmd:"), keysWith(fb, "cmd:")];
  const known = (regs[0].size && regs[1].size) || (cmds[0].size && cmds[1].size);
  const sameFirmware = (regs[0].size > 0 && sameSet(regs[0], regs[1])) || (cmds[0].size > 0 && sameSet(cmds[0], cmds[1]));
  const firmware: CheckResult = known ? (sameFirmware ? "match" : "differs") : "unknown";
  checks.push({ name: "firmware", result: firmware, detail: firmware === "match" ? "same registers or commands" : firmware === "differs" ? "registers or commands differ: the driver needs changes" : "register map not stored for both" });

  const footprint = pkg === "match" && pins === "match";
  const level: Level = footprint && address === "match" && supply === "match" && firmware === "match" && protocol === "match"
    ? "drop-in"
    : footprint && address === "match" && supply !== "differs"
      ? "footprint"
      : "functional";
  return { level, checks };
}

export interface AlternativeOptions {
  /** Every library part, already loaded (getPart for each). */
  parts: Part[];
  /** Where an alternative is sold: the status line lookup. Omit to skip offers (they cost data reads). */
  status?: (mpn: string) => Promise<PartStatus>;
  /** Most alternatives to look up offers for. */
  limit?: number;
}

/** The alternatives for one part, best fit first: drop-in, then footprint, then functional. */
export async function alternativesFor(part: Part, options: AlternativeOptions): Promise<Alternative[]> {
  const rank = (level: Level) => LEVELS.indexOf(level);
  const found = options.parts
    .filter((other) => norm(other.mpn) !== norm(part.mpn))
    .flatMap((other) => {
      const compared = compareParts(part, other);
      return compared ? [{ mpn: other.mpn, maker: other.maker, status: other.status, basis: BASIS, ...compared }] : [];
    })
    .sort((x, y) => rank(x.level) - rank(y.level) || x.mpn.localeCompare(y.mpn));
  if (!options.status) return found;

  const limit = options.limit ?? 5;
  const withOffers: Alternative[] = [];
  // One at a time: the data reads share a rate limit with every other agent.
  for (const [i, alternative] of found.entries()) {
    if (i >= limit) {
      withOffers.push(alternative);
      continue;
    }
    try {
      const status = await options.status(alternative.mpn);
      withOffers.push({
        ...alternative,
        offers: {
          lifecycle: status.lifecycle.value,
          verdict: status.verdict,
          sources: status.price.sources.map(({ source, url, usd_qty1, usd_qty100, stock, fetched_at }) => ({ source, url, usd_qty1, usd_qty100, stock, fetched_at })),
        },
      });
    } catch (error) {
      withOffers.push({ ...alternative, offers: { error: error instanceof Error ? error.message : "status lookup failed" } });
    }
  }
  return withOffers;
}
