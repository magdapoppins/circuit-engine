import { requestJson, requireEnv } from "./http";

const BASE = "https://api.keenable.ai/v1";

export interface RequestControls {
  retries?: number;
  timeoutMs?: number;
}

export interface SearchOptions extends RequestControls {
  maxResults?: number;
}

export interface SearchResult {
  url: string;
  title: string;
  description?: string;
  snippet?: string;
}

export interface SearchResponse {
  query: string;
  results: SearchResult[];
}

export interface FetchError {
  status: number;
  code?: string;
  message?: string;
  retryable?: boolean;
  retry_after_seconds?: number;
}

/** One entry per URL. A failed URL still comes back with HTTP 200 and carries `error` instead of content. */
export interface FetchResult<T> {
  url: string;
  title?: string;
  content?: string;
  structured?: T;
  stale?: boolean;
  truncated?: boolean;
  total_chars?: number;
  usage?: { credits?: number; cost?: { amount?: number; currency?: string }; [key: string]: unknown };
  error?: FetchError;
}

export interface FetchOptions extends RequestControls {
  maxAgeHours?: number;
  /** Pages are cut at 50,000 characters unless this is set (the result then says truncated: true). */
  maxChars?: number;
}

function post<T>(path: string, body: unknown, { retries, timeoutMs }: RequestControls): Promise<T> {
  return requestJson<T>(`${BASE}${path}`, {
    service: "keenable",
    method: "POST",
    headers: { "X-API-Key": requireEnv("KEENABLE_API_KEY") },
    body,
    retries,
    timeoutMs,
  });
}

export function search(query: string, options: SearchOptions = {}): Promise<SearchResponse> {
  const { maxResults, ...controls } = options;
  return post<SearchResponse>("/search", { query, max_results: maxResults }, controls);
}

/** Fetch pages and extract the fields described by a JSON Schema. */
export async function fetchTyped<T = Record<string, unknown>>(
  urls: string[],
  schema: Record<string, unknown>,
  options: FetchOptions = {},
): Promise<FetchResult<T>[]> {
  const { maxAgeHours, maxChars, ...controls } = options;
  const response = await post<{ results: FetchResult<T>[] }>(
    "/fetch",
    {
      urls,
      content: { schema, max_chars: maxChars },
      retrieval: maxAgeHours === undefined ? undefined : { max_age_hours: maxAgeHours },
    },
    { timeoutMs: 90_000, ...controls },
  );
  return response.results;
}
