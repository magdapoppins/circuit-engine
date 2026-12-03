// Keenable calls for the status line: spaced to stay under 2 requests per second, with cost and freshness kept.
import { ApiError } from "../http";
import { fetchTyped, search, type FetchResult, type SearchResult } from "../keenable";
import { SCHEMA, type Extracted, type Fetched } from "./parse";
import type { SourceRef } from "./types";

const SPACING_MS = 550;
/** A copy this young counts as read now; anything older is read from the site. */
const FRESH_HOURS = 1;

// One queue per process, also across Next.js dev reloads.
const queue = globalThis as unknown as { partsDeskKeenableNext?: number };

async function slot(): Promise<void> {
  const at = Math.max(Date.now(), queue.partsDeskKeenableNext ?? 0);
  queue.partsDeskKeenableNext = at + SPACING_MS;
  await new Promise((resolve) => setTimeout(resolve, at - Date.now()));
}

export interface Hit extends SearchResult {
  /** When Keenable stored its copy. */
  acquired_at?: string;
}

type Usage = { cost?: { amount?: number } };

export interface PageRead extends Fetched {
  fetched_at: string;
  via: SourceRef["via"];
  age_hours: number | null;
  as_of: string | null;
}

export class Session {
  cost = 0;
  calls = 0;
  failures = 0;
  readonly errors: string[] = [];

  private async call<T>(run: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await slot();
      this.calls++;
      try {
        return await run();
      } catch (error) {
        if (attempt < 2 && error instanceof ApiError && (error.status === 429 || error.status >= 500)) continue;
        this.failures++;
        this.errors.push(error instanceof Error ? error.message.slice(0, 200) : "request failed");
        throw error;
      }
    }
  }

  /** Search results; an empty list when the search fails. */
  async search(query: string, maxResults = 10): Promise<Hit[]> {
    try {
      const response = await this.call(() => search(query, { maxResults, retries: 0, timeoutMs: 25_000 }));
      this.cost += (response as { usage?: Usage }).usage?.cost?.amount ?? 0;
      return response.results as Hit[];
    } catch {
      return [];
    }
  }

  private async fetchOnce(url: string, maxAgeHours: number, timeoutMs: number): Promise<FetchResult<Extracted> | null> {
    try {
      const [result] = await this.call(() => fetchTyped<Extracted>([url], SCHEMA, { maxAgeHours, retries: 0, timeoutMs }));
      this.cost += (result?.usage as Usage | undefined)?.cost?.amount ?? 0;
      return result ?? null;
    } catch {
      return null;
    }
  }

  /** Read a page live (or a copy under an hour old); if the site refuses, fall back to Keenable's stored copy. */
  async read(url: string, storedAt?: string): Promise<PageRead | null> {
    let result = await this.fetchOnce(url, FRESH_HOURS, 22_000);
    let stored = false;
    if (!result || (result.error && result.error.code !== "page_not_found")) {
      result = await this.fetchOnce(url, -1, 10_000);
      stored = true;
    }
    if (!result || result.error || !result.content) return null;
    const now = new Date();
    const sku = (result.usage as { sku?: string } | undefined)?.sku;
    const live = !stored && !result.stale && sku === "fetch.live";
    let age: number | null = live ? 0 : FRESH_HOURS;
    let asOfTime: string | null = new Date(now.getTime() - (age ?? 0) * 3_600_000).toISOString();
    if (stored || result.stale) {
      age = storedAt ? Math.max(0, Math.ceil((now.getTime() - Date.parse(storedAt)) / 3_600_000)) : null;
      asOfTime = storedAt ?? null;
    }
    return {
      url,
      title: result.title ?? "",
      content: result.content,
      structured: result.structured ?? {},
      fetched_at: now.toISOString(),
      via: live ? "live" : "index",
      age_hours: age,
      as_of: asOfTime,
    };
  }
}
