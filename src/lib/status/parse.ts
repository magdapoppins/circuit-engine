// Turning one fetched distributor page into a listing. Where a page has a fixed shape we read it from the content
// ourselves; the schema extraction is only trusted for values that also appear in that content.
import { mapTerm, type Statement } from "./lifecycle";
import { mentions, safeDecode, type Listing } from "./match";
import type { Distributor } from "./types";

export const SCHEMA = {
  type: "object",
  properties: {
    manufacturer: { type: ["string", "null"], description: "manufacturer of the main product on this page" },
    part_number: { type: ["string", "null"], description: "full manufacturer part number of the main product on this page" },
    stock: { type: ["integer", "null"], description: "units of this product in stock now; 0 only if the page says none; null if not shown" },
    price_usd_qty1: { type: ["number", "null"], description: "USD unit price at quantity 1; null if not shown or not USD" },
    price_usd_qty100: { type: ["number", "null"], description: "USD unit price at quantity 100; null if not shown or not USD" },
    lifecycle_status: {
      type: ["string", "null"],
      description: "part status of this product exactly as written on the page (not of substitutes); null if not stated",
    },
  },
};

export interface Extracted {
  manufacturer?: string | null;
  part_number?: string | null;
  stock?: number | null;
  price_usd_qty1?: number | null;
  price_usd_qty100?: number | null;
  lifecycle_status?: string | null;
}

export interface Fetched {
  url: string;
  title: string;
  content: string;
  structured: Extracted;
}

export interface ParsedListing extends Listing {
  usd_qty1: number | null;
  usd_qty100: number | null;
  stock: number | null;
  lifecycle: Statement | null;
}

const num = (text: string) => Number(text.replace(/[,\s ]/g, ""));
const text = (value: unknown) => (typeof value === "string" && !/^\s*(|null|none|n\/a|unknown)\s*$/i.test(value) ? value.trim() : null);
const plain = (markdown: string) => markdown.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/\*\*/g, "");

type Break = [qty: number, usd: number];

/** Price at one unit and at a hundred, from ascending price breaks. A minimum order above the quantity gives null. */
export function atQuantities(breaks: Break[]): { usd_qty1: number | null; usd_qty100: number | null } {
  const at = (qty: number) => breaks.filter(([q, usd]) => q <= qty && usd > 0).sort((a, b) => b[0] - a[0])[0]?.[1] ?? null;
  return { usd_qty1: at(1), usd_qty100: at(1) === null ? (breaks.find(([q]) => q === 100)?.[1] ?? null) : at(100) };
}

function term(value: string | null | undefined): Statement | null {
  const status = text(value);
  const mapped = status ? mapTerm(status) : null;
  return mapped ? { value: mapped, term: status! } : null;
}

export function parseDigiKey(page: Fetched): ParsedListing | null {
  const body = plain(page.content);
  const slug = page.url.match(/\/products\/detail\/[^/]+\/([^/]+)\/\d+/)?.[1];
  const number = body.match(/Manufacturer Product Number\s*\|?\s*([^|\n]+)/)?.[1].trim();
  const mpn = number ?? text(page.structured.part_number) ?? (slug ? safeDecode(slug) : null);
  if (!mpn) return null;
  const maker =
    body.match(/\|\s*Manufacturer\s*\|\s*([^|\n]+?)\s*\|/)?.[1] ??
    body.match(/\nManufacturer\n+([^\n|]+)\n/)?.[1] ??
    text(page.structured.manufacturer);
  const status = body.match(/Part Status[\s|:]*(Active|Obsolete|Not For New Designs|Last Time Buy|Discontinued at Digi-?Key|Preliminary)/i)?.[1];
  const stock = body.match(/In-Stock:\s*([\d,]+)/)?.[1];
  // Price tables, one per packaging; the one that starts at a single unit is the one a buyer of one pays.
  const tables: Break[][] = [];
  for (const line of body.split("\n")) {
    if (/^\|\s*Quantity\s*\|\s*Unit Price/i.test(line)) tables.push([]);
    const row = line.match(/^\|\s*([\d,]+)\s*\|\s*\$\s?([\d,.]+)\s*\|/);
    if (row) tables.at(-1)?.push([num(row[1]), num(row[2])]);
  }
  const usd = /(^|\.)digikey\.com$/.test(new URL(page.url).hostname);
  const table = tables.find((t) => t[0]?.[0] === 1) ?? [];
  return {
    mpns: [mpn],
    manufacturer: maker ?? null,
    title: page.title,
    ...atQuantities(usd ? table : []),
    stock: stock ? num(stock) : null,
    lifecycle: term(status ?? null),
  };
}

/** LCSC's own part API (JSON, wrapped in <pre> by the fetcher). */
export function parseLcsc(page: Fetched): ParsedListing | null {
  const json = page.content.slice(page.content.indexOf('{"'), page.content.lastIndexOf("}") + 1);
  let result: Record<string, unknown> | undefined;
  try {
    result = (JSON.parse(json.replace(/&quot;/g, '"')) as { result?: Record<string, unknown> }).result;
  } catch {
    return null;
  }
  const model = text(result?.productModel);
  if (!result || !model) return null;
  const ladder = Array.isArray(result.productPriceList) ? (result.productPriceList as { ladder: number; usdPrice: number }[]) : [];
  return {
    mpns: [model.replace(/&amp;/g, "&")],
    manufacturer: text(result.brandNameEn),
    title: text(result.title) ?? model,
    ...atQuantities(ladder.map((step) => [step.ladder, step.usdPrice] as Break)),
    stock: typeof result.stockNumber === "number" ? result.stockNumber : null,
    lifecycle: null, // LCSC's "productCycle" is not the manufacturer's status.
  };
}

export function parseTme(page: Fetched): ParsedListing | null {
  const body = plain(page.content);
  const symbol = body.match(/TME Symbol:\s*\n?\s*([^\n]+)/)?.[1]?.trim();
  const number = body.match(/Manufacturer part number:\s*\n?\s*([^\n]+)/)?.[1]?.trim();
  const mpns = [number, symbol, text(page.structured.part_number)].filter((m): m is string => !!m);
  if (!mpns.length) return null;
  const breaks: Break[] = [...body.matchAll(/Net price for quantities from ([\d ,]+) pcs - ([\d ,.]+?) USD/g)].map((m) => [num(m[1]), num(m[2])]);
  const stock = body.match(/([\d , ]+?)\s+in TME stock/)?.[1];
  return {
    mpns,
    manufacturer: body.match(/Manufacturer:\s*([^\n|]+)/)?.[1]?.trim() ?? text(page.structured.manufacturer),
    title: page.title,
    ...atQuantities(breaks),
    stock: stock && /\d/.test(stock) ? num(stock) : null,
    lifecycle: null,
  };
}

/** Does the page's content show this number (with or without thousands separators)? */
function shows(content: string, value: number): boolean {
  const flat = content.replace(/(\d)[, ](?=\d{3}\b)/g, "$1");
  return new RegExp(`(?<![\\d.])${String(value).replace(".", "\\.")}0*(?![\\d])`).test(flat);
}

/** Any other distributor: the schema extraction, each value checked against the content it came from. */
export function parseGeneric(page: Fetched, source: Distributor, mpn: string): ParsedListing | null {
  const s = page.structured;
  const number = text(s.part_number);
  if (!number) return null;
  const stock = typeof s.stock === "number" && s.stock >= 0 && /stock/i.test(page.content) && shows(page.content, s.stock) ? s.stock : null;
  const status = text(s.lifecycle_status);
  // Prices only from the US storefront we have checked; Future's extraction mixes up price breaks.
  const usd = source === "farnell" && /(^|\.)newark\.com$/.test(new URL(page.url).hostname);
  const price = (value: number | null | undefined) => (usd && typeof value === "number" && value > 0 && shows(page.content, value) ? value : null);
  return {
    mpns: [number],
    manufacturer: text(s.manufacturer) ?? null,
    title: page.title,
    usd_qty1: price(s.price_usd_qty1),
    usd_qty100: price(s.price_usd_qty100),
    stock,
    lifecycle: status && page.content.toLowerCase().includes(status.toLowerCase()) && mentions(`${page.title} ${page.content}`, mpn) ? term(status) : null,
  };
}

export function parseListing(source: Distributor, page: Fetched, mpn: string): ParsedListing | null {
  if (source === "digikey") return parseDigiKey(page);
  if (source === "lcsc") return parseLcsc(page);
  if (source === "tme") return parseTme(page);
  return parseGeneric(page, source, mpn);
}
