// Where to look. Sources are tried in the order they proved readable through Keenable (docs/status-results.md):
// DigiKey (lifecycle, price, stock), LCSC's part API (price, stock), TME (price, stock), Future (lifecycle),
// Farnell/Newark, then RS. Mouser blocks the fetcher and Arrow and Avnet never surfaced, so they are not asked.
import type { Hit, PageRead, Session } from "./client";
import { manufacturerStatement, noticeStatement } from "./lifecycle";
import { baseMpn, canonicalMaker, checkListing, hostOf, isBoardListing, isMakerUrl, makerDomains, mentions, namesProduct, onDomain, productName, safeDecode } from "./match";
import { parseListing, type ParsedListing } from "./parse";
import type { Distributor, LifecycleClaim, Offer, SourceRef } from "./types";

interface Shop {
  source: Distributor;
  site: string;
  domains: string[];
  /** The URL to read for a hit, or null when the hit is not a product page of this part. */
  target: (hit: Hit, mpn: string) => string | null;
}

const named = (hit: Hit, mpn: string) => mentions(`${hit.title} ${safeDecode(hit.url)}`, mpn) && !isBoardListing(hit.title);
const product = (path: RegExp) => (hit: Hit, mpn: string) => (path.test(hit.url) && named(hit, mpn) ? hit.url.split("?")[0] : null);

export const SHOPS: Shop[] = [
  { source: "digikey", site: "digikey.com", domains: ["digikey.com"], target: product(/\/products\/detail\//) },
  {
    source: "lcsc",
    site: "lcsc.com",
    domains: ["lcsc.com", "jlcpcb.com"],
    target: (hit, mpn) => {
      const code = hit.url.match(/(?:\/|_)(C\d{3,9})(?:\.html)?(?:$|\?)/)?.[1];
      return code && named(hit, mpn) ? `https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=${code}` : null;
    },
  },
  { source: "tme", site: "tme.eu", domains: ["tme.eu"], target: product(/\/details\//) },
  { source: "future", site: "futureelectronics.com", domains: ["futureelectronics.com"], target: product(/\/p\//) },
  { source: "farnell", site: "newark.com", domains: ["newark.com", "farnell.com", "element14.com"], target: product(/\/dp\//) },
  { source: "rs", site: "rs-online.com", domains: ["rs-online.com"], target: product(/\/p\//) },
];

/** English and US storefronts first. */
const preference = (url: string) => {
  const host = hostOf(url);
  if (/^(www\.)?(digikey\.com|newark\.com|futureelectronics\.com)$/.test(host)) return 3;
  if (/tme\.eu\/en\/|uk\.farnell|uk\.rs-online/.test(url)) return 2;
  return 1;
};

const ref = (source: SourceRef["source"], page: PageRead): SourceRef => ({
  source,
  url: page.url,
  fetched_at: page.fetched_at,
  via: page.via,
  age_hours: page.age_hours,
  as_of: page.as_of,
});

export interface ShopFinding {
  source: Distributor;
  page: PageRead;
  listing: ParsedListing;
}

export async function readShop(session: Session, shop: Shop, mpn: string, manufacturer: string | null): Promise<{ found: ShopFinding | null; rejected: string[] }> {
  const targets = new Map<string, Hit>();
  // DigiKey carries the most, so a search that misses it gets a second wording.
  const wordings = shop.source === "digikey" ? ["price stock", "part status"] : ["price stock"];
  for (const wording of wordings) {
    if (targets.size) break;
    const hits = await session.search(`${manufacturer ?? ""} ${mpn} ${wording} site:${shop.site}`.trim(), 10);
    for (const hit of hits.filter((h) => shop.domains.some((d) => onDomain(h.url, d))).sort((a, b) => preference(b.url) - preference(a.url))) {
      const url = shop.target(hit, mpn);
      if (url && !targets.has(url)) targets.set(url, hit);
    }
  }
  const rejected: string[] = [];
  let found: ShopFinding | null = null;
  for (const [url, hit] of [...targets].slice(0, 2)) {
    // A stored copy's date is only known for the URL the search returned.
    const page = await session.read(url, url === hit.url ? hit.acquired_at : undefined);
    if (!page) continue;
    const listing = parseListing(shop.source, page, mpn);
    if (!listing) continue;
    const check = checkListing(listing, mpn, manufacturer);
    if (!check.ok) {
      rejected.push(`${shop.source}: rejected a listing, ${check.why}`);
      continue;
    }
    const useful = listing.lifecycle || listing.stock !== null || listing.usd_qty1 !== null;
    if (!found || useful) found = { source: shop.source, page, listing };
    if (useful) break;
  }
  return { found, rejected };
}

export function shopEvidence(found: ShopFinding): { claim: LifecycleClaim | null; offer: Offer | null } {
  const { source, page, listing } = found;
  const base = ref(source, page);
  const { usd_qty1, usd_qty100, stock, lifecycle } = listing;
  return {
    claim: lifecycle ? { ...base, ...lifecycle } : null,
    offer: stock !== null || usd_qty1 !== null || usd_qty100 !== null ? { ...base, source, usd_qty1, usd_qty100, stock } : null,
  };
}

/**
 * Discontinuation notices a distributor keeps on its own site. They count as that distributor's word, not the
 * manufacturer's: we cannot check that the copy is the maker's current one.
 */
function hostedNotices(hits: Hit[], mpn: string): { source: Distributor; hit: Hit }[] {
  const notices = new Map<Distributor, Hit>();
  for (const hit of hits) {
    const shop = SHOPS.find((s) => s.domains.some((d) => onDomain(hit.url, d)));
    if (!shop || !/pcn|eol|pdn|discontinu/i.test(safeDecode(hit.url))) continue;
    if (!notices.has(shop.source) && mentions(`${hit.title} ${hit.snippet ?? ""}`, mpn)) notices.set(shop.source, hit);
  }
  return [...notices].slice(0, 2).map(([source, hit]) => ({ source, hit }));
}

/** The series a number belongs to, as manufacturers name it: NRF24L01P-R -> NRF24, ESP32-WROOM-32D -> ESP32. */
export const family = (mpn: string) => mpn.match(/^[A-Za-z]+-?\d+/)?.[0] ?? mpn;

/** Statements on the manufacturer's own site: the part's page, its notices, and the family's lifecycle page. */
export async function readManufacturer(session: Session, mpn: string, manufacturer: string): Promise<LifecycleClaim[]> {
  const maker = makerDomains(manufacturer).length ? canonicalMaker(manufacturer) : manufacturer;
  const [domain] = makerDomains(maker);
  const base = baseMpn(mpn);
  const queries = [
    `${maker} ${base} product status active obsolete${domain ? ` site:${domain}` : ""}`,
    `${maker} ${family(mpn)} series product status not recommended for new designs`,
    `${maker} ${mpn} end of life PCN obsolete NRND notice`,
  ];
  const results = await Promise.all(queries.map((q) => session.search(q, 10)));
  const scored = new Map<string, { hit: Hit; score: number }>();
  for (const [index, hits] of results.entries()) {
    for (const [rank, hit] of hits.entries()) {
      if (!isMakerUrl(hit.url, maker) || isBoardListing(hit.title)) continue;
      const text = `${hit.title} ${safeDecode(hit.url)}`;
      const product = productName(mpn);
      const own = mentions(text, base) || mentions(text, mpn) || (!!product && namesProduct(`${hit.title} | ${safeDecode(hit.url)}`, product));
      const series = /series|family/i.test(text) && mentions(text.replace(/[- ](series|family)/gi, " "), family(mpn));
      const listed = mentions(hit.snippet ?? "", mpn) && /obsolete|end.of.life|\bEOL\b|NRND|discontinu|not recommended/i.test(hit.snippet ?? "");
      if (!own && !series && !listed) continue;
      const score = (own ? 4 : 0) + (series ? 5 : 0) + (listed ? 3 : 0) + (/\.pdf/i.test(hit.url) ? -2 : 1) + (/\/en\/|\/en-|\.com\/products?\//i.test(hit.url) ? 1 : 0) - rank / 20 - index / 10;
      const key = hit.url.split("?__")[0];
      if (!scored.has(key) || scored.get(key)!.score < score) scored.set(key, { hit, score });
    }
  }
  const best = [...scored.values()].sort((a, b) => b.score - a.score).slice(0, 4);
  const claims = await Promise.all([
    ...best.map(async ({ hit }) => {
      const page = await session.read(hit.url, hit.acquired_at);
      const statement = page && manufacturerStatement(page, mpn);
      return page && statement ? { ...ref("manufacturer", page), ...statement } : null;
    }),
    ...hostedNotices(results.flat(), mpn).map(async ({ source, hit }) => {
      const page = await session.read(hit.url, hit.acquired_at);
      const statement = page && noticeStatement(page, mpn);
      return page && statement ? { ...ref(source, page), ...statement } : null;
    }),
  ]);
  return claims.filter((claim): claim is LifecycleClaim => claim !== null);
}
