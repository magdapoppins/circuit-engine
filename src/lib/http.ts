import { setTimeout as sleep } from "node:timers/promises";
import { stageSignal } from "./run-stage";

export class ApiError extends Error {
  constructor(
    readonly service: string,
    readonly status: number,
    readonly body: unknown,
    path: string,
  ) {
    super(`${service} ${path} failed with HTTP ${status}: ${JSON.stringify(body)?.slice(0, 500)}`);
    this.name = "ApiError";
  }
}

export interface RequestOptions {
  service: string;
  method?: "GET" | "POST";
  headers: Record<string, string>;
  body?: unknown;
  /** Extra attempts after the first one. */
  retries?: number;
  /** Set false when repeating the request could apply it twice: then only 429 is retried. */
  retryServerErrors?: boolean;
  timeoutMs?: number;
}

export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set (see .env.example)`);
  return value;
}

export async function requestJson<T>(url: string, options: RequestOptions): Promise<T> {
  const { service, method = "GET", headers, body, retries = 2, retryServerErrors = true, timeoutMs = 60_000 } = options;
  const stage = stageSignal();
  for (let attempt = 0; ; attempt++) {
    stage?.throwIfAborted();
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(url, {
      method,
      headers: body === undefined ? headers : { ...headers, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: stage ? AbortSignal.any([stage, timeout]) : timeout,
      cache: "no-store",
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // keep the raw text for the error
    }
    if (response.ok) {
      if (typeof parsed === "string") throw new ApiError(service, response.status, parsed, new URL(url).pathname);
      return parsed as T;
    }
    const retryable = response.status === 429 || (retryServerErrors && response.status >= 500);
    if (!retryable || attempt >= retries) throw new ApiError(service, response.status, parsed, new URL(url).pathname);
    const retryAfter = Number(response.headers.get("retry-after"));
    await sleep(retryAfter > 0 ? Math.min(retryAfter, 10) * 1000 : 300 * 2 ** attempt, undefined, { signal: stage });
  }
}
