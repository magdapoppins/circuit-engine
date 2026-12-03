import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ModelHttpError, ModelTimeoutError, retryModel } from "../src/lib/driver/model-retry";

describe("retryModel", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
    vi.setSystemTime(new Date("2026-12-03T12:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  it("retries 429 and 5xx with default 250ms and 500ms delays, then returns the result", async () => {
    const log = vi.fn();
    const attempt = vi.fn()
      .mockRejectedValueOnce(new ModelHttpError(429, "1.5"))
      .mockRejectedValueOnce(new ModelHttpError(503))
      .mockResolvedValueOnce({ text: "driver" });
    const result = retryModel({ provider: "verda", timeoutMs: 3_000, log, attempt });

    await vi.advanceTimersByTimeAsync(249);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(499);
    expect(attempt).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({ text: "driver" });
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(log.mock.calls).toEqual([
      ["verda inference retry 1/2 after HTTP 429 (250ms)"],
      ["verda inference retry 2/2 after HTTP 503 (500ms)"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["2", "Thu, 03 Dec 2026 12:00:02 GMT"])("honors Retry-After: %s", async (retryAfter) => {
    const attempt = vi.fn().mockRejectedValueOnce(new ModelHttpError(429, retryAfter)).mockResolvedValueOnce("ok");
    const result = retryModel({ provider: "model", timeoutMs: 4_000, attempt });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe("ok");
    expect(attempt).toHaveBeenCalledTimes(2);
  });

  it("does not wait or retry when Retry-After cannot fit within the deadline", async () => {
    const attempt = vi.fn().mockRejectedValue(new ModelHttpError(503, "10"));
    const log = vi.fn();
    await expect(retryModel({ provider: "model", timeoutMs: 3_000, log, attempt })).rejects.toMatchObject({ status: 503 });
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the final HTTP error after two retries", async () => {
    const last = new ModelHttpError(502, "3");
    const attempt = vi.fn()
      .mockRejectedValueOnce(new ModelHttpError(500))
      .mockRejectedValueOnce(new ModelHttpError(429))
      .mockRejectedValue(last);
    const outcome = expect(retryModel({ provider: "model", timeoutMs: 3_000, attempt })).rejects.toBe(last);
    await vi.advanceTimersByTimeAsync(750);
    await outcome;
    expect(last).toMatchObject({ name: "ModelHttpError", status: 502, retryAfter: "3" });
    expect(attempt).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses the available time for a single attempt when the backoff does not fit", async () => {
    const attempt = vi.fn<(signal: AbortSignal) => Promise<never>>(() => new Promise<never>(() => {}));
    const outcome = expect(retryModel({ provider: "model", timeoutMs: 200, attempt }))
      .rejects.toBeInstanceOf(ModelTimeoutError);
    await vi.advanceTimersByTimeAsync(199);
    expect(attempt.mock.calls[0][0].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(attempt.mock.calls[0][0].aborted).toBe(true);
    expect(attempt).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts a stalled body read and retries with a fresh signal even if the body ignores the abort", async () => {
    const signals: AbortSignal[] = [];
    const body = vi.fn(() => new Promise<string>(() => {}));
    const attempt = vi.fn(async (signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length > 1) return "ok";
      const response = await Promise.resolve({ text: body });
      return response.text();
    });
    const result = retryModel({ provider: "model", timeoutMs: 3_750, attempt });
    await vi.advanceTimersByTimeAsync(999);
    expect(body).toHaveBeenCalledTimes(1);
    const first = attempt.mock.calls[0][0];
    expect(first.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.aborted).toBe(true);
    expect(first.reason).toBeInstanceOf(ModelTimeoutError);
    expect(attempt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBe("ok");
    const second = attempt.mock.calls[1][0];
    expect(second).not.toBe(first);
    expect(second.aborted).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("aborts all stalled attempts within the shared deadline and logs only safe retry details", async () => {
    const log = vi.fn();
    const signals: AbortSignal[] = [];
    const attempt = vi.fn((signal: AbortSignal) => {
      signals.push(signal);
      if (signals.length === 1) return Promise.reject(new ModelHttpError(503, "private header\nsecond line"));
      return new Promise<never>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("private provider error")), { once: true });
      });
    });
    const outcome = expect(retryModel({ provider: "https://secret/path\nforged", timeoutMs: 3_750, log, attempt }))
      .rejects.toBeInstanceOf(ModelTimeoutError);
    await vi.advanceTimersByTimeAsync(3_749);
    expect(signals).toHaveLength(3);
    expect(signals.map((signal) => signal.aborted)).toEqual([false, true, false]);
    await vi.advanceTimersByTimeAsync(1);
    await outcome;
    expect(signals[2].aborted).toBe(true);
    expect(log.mock.calls).toEqual([
      ["model inference retry 1/2 after HTTP 503 (250ms)"],
      ["model inference retry 2/2 after timeout (500ms)"],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([new ModelHttpError(400), new ModelHttpError(401), new ModelHttpError(404), new ModelHttpError(600),
    new SyntaxError("invalid response body"), new DOMException("unrelated abort", "AbortError")])(
    "does not retry non-transient errors (%s)", async (error) => {
      const log = vi.fn();
      const attempt = vi.fn().mockRejectedValue(error);
      await expect(retryModel({ provider: "model", timeoutMs: 3_000, log, attempt })).rejects.toBe(error);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(log).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});
