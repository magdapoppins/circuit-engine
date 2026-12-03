import { abortable, stageLog, stageSignal } from "../run-stage";

const BACKOFF_MS = [250, 500] as const;

/** The inference request failed; asking for a code repair would be another provider retry. */
export class ModelRequestError extends Error {}

export class ModelHttpError extends ModelRequestError {
  readonly status: number;
  readonly retryAfter: string | null;

  constructor(status: number, retryAfter: string | null = null) {
    super(`Model returned HTTP ${status}`);
    this.name = "ModelHttpError";
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export class ModelTimeoutError extends Error {
  constructor(message = "Model inference timed out") {
    super(message);
    this.name = "ModelTimeoutError";
  }
}

interface RetryModelOptions<T> {
  provider: string;
  timeoutMs: number;
  log?: (line: string) => void;
  canRetry?: () => boolean;
  attempt: (signal: AbortSignal) => Promise<T>;
}

function retryAfterMs(header: string | null): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) return Number(value) * 1_000;

  // Check HTTP-date shapes before Date.parse, which accepts e.g. "1.5" as a date.
  const standard = /^[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i;
  const rfc850 = /^[a-z]+, \d{2}-[a-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/i;
  const asctime = /^[a-z]{3} [a-z]{3} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/i;
  const date = asctime.test(value) ? Date.parse(`${value} GMT`)
    : standard.test(value) || rfc850.test(value) ? Date.parse(value) : NaN;
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

const transportTimeouts = new Set(["UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "ETIMEDOUT"]);

/** Never surface provider error text; preserve typed deadlines and transport timeouts. */
export function modelRequestFailure(error: unknown, signal: AbortSignal, message: string): Error {
  signal.throwIfAborted();
  const meta = error as { name?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  if (meta?.name === "TimeoutError" || transportTimeouts.has(String(meta?.cause?.code ?? meta?.code))) return new ModelTimeoutError();
  return new ModelRequestError(message);
}

async function runAttempt<T>(attempt: RetryModelOptions<T>["attempt"], deadline: number, parent?: AbortSignal): Promise<T> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const timeout = new ModelTimeoutError();
  const timer = setTimeout(() => controller.abort(timeout), Math.ceil(deadline - performance.now()));
  try {
    // Cover the whole attempt, including body reads; some clients never settle on abort.
    const result = await abortable(signal, () => attempt(signal));
    if (performance.now() >= deadline) throw timeout;
    return result;
  } catch (error) {
    parent?.throwIfAborted();
    // A slow callback can settle after its deadline but before the timer gets CPU time.
    if (performance.now() >= deadline) {
      controller.abort(timeout);
      throw timeout;
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function waitBackoff(ms: number, parent?: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wait = () => new Promise<void>((ready) => { timer = setTimeout(ready, ms); });
  try { await (parent ? abortable(parent, wait) : wait()); }
  finally { clearTimeout(timer); }
}

/** Retry one read-only inference step, not a billing operation. Consume the body inside attempt. */
export async function retryModel<T>({ provider, timeoutMs, log = stageLog, canRetry, attempt }: RetryModelOptions<T>): Promise<T> {
  const parent = stageSignal();
  // Node's timers overflow above the signed 32-bit delay limit.
  if (timeoutMs > 2_147_483_647) throw new RangeError("Model timeout exceeds the timer limit");
  const deadline = performance.now() + timeoutMs;
  // Only print a short provider label, never a URL, response body, header or error message.
  const label = /^[a-z\d_-]{1,32}$/i.test(provider) ? provider : "model";

  for (let index = 0; ; index++) {
    parent?.throwIfAborted();
    const now = performance.now();
    const remaining = deadline - now;
    if (!(remaining > 0)) throw new ModelTimeoutError();

    // Reserve room for default backoffs, then share what remains between attempts.
    let available = remaining;
    let slots = 1;
    for (const delay of BACKOFF_MS.slice(index)) {
      if (available - delay < slots + 1) break;
      available -= delay;
      slots++;
    }
    const attemptDeadline = slots === 1 ? deadline : now + available / slots;

    try {
      return await runAttempt(attempt, attemptDeadline, parent);
    } catch (error) {
      parent?.throwIfAborted();
      const timedOut = error instanceof ModelTimeoutError;
      const http = error instanceof ModelHttpError ? error : undefined;
      const status = http?.status;
      const transient = status === 429 || (status !== undefined && status >= 500 && status <= 599);
      if (!timedOut && !transient) throw error;

      const backoff: number | undefined = BACKOFF_MS[index];
      if (backoff === undefined || canRetry?.() === false) throw error;
      const wait = (http && retryAfterMs(http.retryAfter)) ?? backoff;
      const wakeAt = performance.now() + wait;
      if (wakeAt >= deadline) throw error;

      log(`${label} inference retry ${index + 1}/${BACKOFF_MS.length} after ${timedOut ? "timeout" : `HTTP ${status}`} (${wait}ms)`);
      const remainingWait = wakeAt - performance.now();
      if (remainingWait > 0) await waitBackoff(Math.ceil(remainingWait), parent);
    }
  }
}
