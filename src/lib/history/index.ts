import { getDb, type Db } from "../db";
import { ApiError, requireEnv } from "../http";
import { extractCapture, type HistoryCapture } from "./extract";
import { knownProducts, makerHost, makerUrl } from "./makers";

export { type HistoryCapture } from "./extract";
export { watchKit, listWatches, pollWatches, listWatchEvents } from "./monitors";

const BASE = "https://api.keenable.ai/v1";
const TTL = 24 * 60 * 60 * 1000;
type Usage = { usage?: { total?: { amount_decimal?: string; amount?: number; currency?: string } } };
type Search = Usage & { results: { url: string }[] };
type Versions = Usage & { versions: { acquired_at: string }[]; has_more?: boolean; next_cursor?: string };
type Archived = Usage & { results: { url: string; status: string; title?: string; acquired_at?: string; content?: string }[] };

export interface HistoryOptions {
  manufacturer?: string;
  productUrl?: string;
}

export interface History {
  mpn: string;
  product_url: string;
  captures: HistoryCapture[];
  changed: boolean;
  summary: string;
  /** Original provider cost to collect this history; cache hits do not incur that cost again. */
  cost_usd: number;
}

export interface HistoryMeasurement {
  history: History;
  monthly_count: number;
  earliest: string | null;
  latest: string | null;
  unread: string[];
}

export class HistoryInputError extends Error {}
export class MakerPageNotFound extends Error {}

async function post<T>(path: string, body: unknown) {
  const response = await fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "X-API-Key": requireEnv("KEENABLE_API_KEY"), "Content-Type": "application/json" },
    body: JSON.stringify(body), cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000),
  });
  // Avoid retaining provider error bodies or forwarding credentials on redirects. No paid request is retried.
  if (!response.ok) throw new ApiError("keenable", response.status, null, path);
  return await response.json() as T;
}

function cost(result: Usage, fallback = 0): number {
  const total = result.usage?.total;
  const value = Number(total?.amount_decimal ?? total?.amount);
  return Number.isFinite(value) && value >= 0 && total?.currency?.toLowerCase() === "usd" ? value : fallback;
}

export function normalizedMpn(value: string) {
  const mpn = value.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9+._/-]{0,63}$/.test(mpn)) throw new HistoryInputError("Provide a valid manufacturer part number.");
  return mpn;
}

async function resolveProduct(mpn: string, options: HistoryOptions) {
  const manufacturer = options.manufacturer?.trim();
  const host = makerHost(manufacturer);
  if (manufacturer && !host) throw new HistoryInputError("Manufacturer is not in the maker registry.");
  if (options.productUrl !== undefined) {
    const url = makerUrl(options.productUrl, mpn, host);
    if (!url) throw new HistoryInputError("Provide a registered manufacturer's product page for this part.");
    return { url, cost: 0 };
  }
  const known = Object.hasOwn(knownProducts, mpn) ? knownProducts[mpn] : undefined;
  if (known && makerUrl(known, mpn, host)) return { url: known, cost: 0 };
  const response = await post<Search>("/search", {
    query: `"${mpn}" official manufacturer product page`, max_results: 12, disable_cards: true,
    ...(host ? { include_domains: [host] } : {}),
  });
  const url = response.results.map((result) => makerUrl(result.url, mpn, host)).find(Boolean);
  if (!url) throw new MakerPageNotFound("No verified manufacturer's product page found.");
  return { url, cost: cost(response) };
}

/** Oldest, newest and nearest captures to the 1/3 and 2/3 dates, without repeating a capture. */
export function sampleVersions(sorted: string[]): string[] {
  if (sorted.length <= 4) return sorted;
  const time = sorted.map(Date.parse);
  const last = sorted.length - 1;
  let previous = 0;
  const middle = [1, 2].map((step) => {
    const target = time[0] + (time[last] - time[0]) * step / 3;
    let best = previous + 1;
    for (let index = best + 1; index <= last - (3 - step); index++) {
      if (Math.abs(time[index] - target) < Math.abs(time[best] - target)) best = index;
    }
    previous = best;
    return sorted[best];
  });
  return [sorted[0], ...middle, sorted[last]];
}

function date(value: string) { return new Date(value).toISOString().slice(0, 10); }

export function summarize(captures: HistoryCapture[]) {
  const lifecycle = captures.filter((capture) => capture.lifecycle !== "not stated");
  const revisions = captures.filter((capture) => capture.datasheet_rev !== null);
  const lifecycleChange = new Set(lifecycle.map((capture) => capture.lifecycle)).size > 1;
  const revisionChange = new Set(revisions.map((capture) => capture.datasheet_rev)).size > 1;
  const steps = lifecycle.filter((capture, index) => !index || lifecycle[index - 1].lifecycle !== capture.lifecycle);
  if (steps.length === 1 && lifecycle.length > 1) steps.push(lifecycle[lifecycle.length - 1]);
  const statusSummary = steps.map((capture) => `${capture.lifecycle} on ${date(capture.acquired_at)}`).join(", ");
  const revisionSteps = revisions.filter((capture, index) => !index || revisions[index - 1].datasheet_rev !== capture.datasheet_rev);
  const revisionSummary = revisionSteps.map((capture) => `${capture.datasheet_rev} on ${date(capture.acquired_at)}`).join(", ");
  return {
    changed: lifecycleChange || revisionChange,
    summary: [statusSummary || (captures.length ? "Lifecycle not stated in sampled captures" : "No readable archived captures"),
      revisionSummary && `Datasheet: ${revisionSummary}`].filter(Boolean).join("; "),
  };
}

/** Measures one part without using the cache. Only derived facts and internal short evidence leave this function. */
export async function measureHistory(value: string, options: HistoryOptions = {}): Promise<HistoryMeasurement> {
  const mpn = normalizedMpn(value);
  const { url, cost: searchCost } = await resolveProduct(mpn, options);
  const monthly = new Map<string, string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;
  let spend = searchCost;
  do {
    const versions: Versions = await post("/time-machine/versions", { url, collapse: "month", limit: 1000, cursor });
    spend += cost(versions);
    for (const { acquired_at } of versions.versions) {
      const timestamp = Date.parse(acquired_at);
      if (!Number.isFinite(timestamp)) continue;
      const month = new Date(timestamp).toISOString().slice(0, 7);
      const existing = monthly.get(month);
      if (!existing || timestamp > Date.parse(existing)) monthly.set(month, acquired_at);
    }
    cursor = versions.has_more ? versions.next_cursor : undefined;
    if (versions.has_more && (!cursor || seenCursors.has(cursor))) throw new Error("Invalid archive pagination.");
    if (cursor) seenCursors.add(cursor);
  } while (cursor);
  const sorted = [...monthly.values()].sort((a, b) => Date.parse(a) - Date.parse(b));
  const captures: HistoryCapture[] = [];
  const unread: string[] = [];
  const partPattern = new RegExp(`(?<![\\w-])${mpn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i");
  for (const as_of of sampleVersions(sorted)) {
    const archive = await post<Archived>("/time-machine/fetch", { urls: [url], as_of });
    spend += cost(archive, 0.004);
    const entry = archive.results[0];
    if (!entry || entry.status !== "ok" || !entry.content || !entry.acquired_at ||
      Date.parse(entry.acquired_at) !== Date.parse(as_of) || !partPattern.test(`${entry.title ?? ""}\n${entry.content}`)) {
      unread.push(as_of);
      continue;
    }
    captures.push(extractCapture(mpn, entry.acquired_at, entry.title ?? "", entry.content));
  }
  return {
    history: { mpn, product_url: url, captures, ...summarize(captures), cost_usd: Number(spend.toFixed(6)) },
    monthly_count: sorted.length, earliest: sorted[0] ?? null, latest: sorted.at(-1) ?? null, unread,
  };
}

const inFlightByDb = new WeakMap<Db, Map<string, Promise<History>>>();

export async function getHistory(value: string, options: HistoryOptions = {}, db: Db = getDb()): Promise<History> {
  const mpn = normalizedMpn(value);
  const key = JSON.stringify([mpn, options.manufacturer?.trim().toLowerCase() ?? null, options.productUrl ?? null]);
  db.exec(`CREATE TABLE IF NOT EXISTS history_cache (
    cache_key TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, result_json TEXT NOT NULL
  )`);
  const row = db.prepare("SELECT result_json FROM history_cache WHERE cache_key = ? AND expires_at > ?")
    .get(key, Date.now()) as { result_json: string } | undefined;
  if (row) return JSON.parse(row.result_json) as History;
  let inFlight = inFlightByDb.get(db);
  if (!inFlight) inFlightByDb.set(db, inFlight = new Map());
  const pending = inFlight.get(key);
  if (pending) return pending;
  const load = measureHistory(mpn, options).then(({ history, unread }) => {
    db.prepare("INSERT OR REPLACE INTO history_cache VALUES (?, ?, ?)")
      .run(key, Date.now() + (unread.length ? 60_000 : TTL), JSON.stringify(history));
    return history;
  }).finally(() => inFlight.delete(key));
  inFlight.set(key, load);
  return load;
}
