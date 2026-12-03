import { describe, expect, it, vi } from "vitest";
import { defaultLlm, llmBackend } from "../src/lib/driver/generate";
import { apiLlm } from "../src/lib/driver/llm-api";

const env = { ANTHROPIC_API_KEY: "mock-key" };
const ok = () => Response.json({ content: [{ type: "text", text: "answer" }] });

it("selects API explicitly or with a key and no command; custom commands otherwise take precedence", () => {
  expect(llmBackend({ DRIVER_LLM: "api", DRIVER_LLM_CMD: "custom" })).toBe("api");
  expect(llmBackend({ ...env, DRIVER_LLM_CMD: "   " })).toBe("api");
  expect(llmBackend({ ...env, DRIVER_LLM_CMD: "custom" })).toBe("command");
  expect(llmBackend({})).toBe("default");
});

it("uses the API adapter when a key is the only generator configuration", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(ok());
  vi.stubGlobal("fetch", fetcher);
  try {
    await expect(defaultLlm(env)("prompt")).resolves.toBe("answer");
    expect(fetcher).toHaveBeenCalledOnce();
  } finally {
    vi.unstubAllGlobals();
  }
});

it("explicit API mode reports a missing key without invoking the shell or fetch", async () => {
  await expect(defaultLlm({ DRIVER_LLM: "api", DRIVER_LLM_CMD: "not-a-real-command" })("prompt"))
    .rejects.toThrow("requires ANTHROPIC_API_KEY");
});

it.each([undefined, "fixture-model"])("sends a Messages request and concatenates text blocks (model override: %s)", async (model) => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ content: [
    { type: "text", text: "first\n" }, { type: "thinking", text: "ignore" }, null, { type: "text", text: "second" },
  ] }));
  await expect(apiLlm({ env: { ...env, DRIVER_LLM_MODEL: model }, fetcher })("prompt")).resolves.toBe("first\nsecond");
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe("https://api.anthropic.com/v1/messages");
  expect(init).toMatchObject({ method: "POST", redirect: "error", headers: {
    "x-api-key": "mock-key", "anthropic-version": "2023-06-01", "content-type": "application/json",
  } });
  expect(JSON.parse(String(init?.body))).toEqual({ model: model ?? "claude-sonnet-5-5", max_tokens: 16_000, messages: [{ role: "user", content: "prompt" }] });
});

it("attributes the returned model and leaves unavailable usage unknown", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    model: "actual-model", usage: { output_tokens: 31 }, content: [{ type: "text", text: "answer" }],
  }));
  const receipt = vi.fn();
  await expect(apiLlm({ env: { ...env, DRIVER_LLM_MODEL: "request-alias" }, fetcher })("prompt", receipt)).resolves.toBe("answer");
  expect(receipt).toHaveBeenCalledExactlyOnceWith({ provider: "anthropic", model: "actual-model", seconds: expect.any(Number), tokens_out: 31 });
});

describe("bounded retry", () => {
  it.each([[429, "0"], [503, "Thu, 01 Jan 1970 00:00:00 GMT"]] as const)("retries %d with Retry-After %s", async (status, retryAfter) => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("", { status, headers: { "retry-after": retryAfter } }))
      .mockResolvedValueOnce(ok());
    await expect(apiLlm({ env, fetcher })("prompt")).resolves.toBe("answer");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][1]?.signal).not.toBe(fetcher.mock.calls[1][1]?.signal);
  });

  it.each(["60", "Sat, 01 Jan 2100 00:00:00 GMT"])("does not retry when Retry-After exceeds the remaining deadline (%s)", async (retryAfter) => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response("private details", { status: 429, headers: { "retry-after": retryAfter } }));
    await expect(apiLlm({ env, fetcher, timeoutMs: 200 })("prompt")).rejects.toThrow(/^Anthropic Messages API returned HTTP 429$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([401, 502])("retries at most twice and never retries authentication errors (%d)", async (status) => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response("private details", { status, headers: { "retry-after": "0" } }));
    await expect(apiLlm({ env, fetcher })("prompt")).rejects.toThrow(new RegExp(`^Anthropic Messages API returned HTTP ${status}$`));
    expect(fetcher).toHaveBeenCalledTimes(status === 502 ? 3 : 1);
  });

  it("retries a transport timeout, then attributes only the successful request", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError("private timeout", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }))
      .mockResolvedValueOnce(Response.json({ model: "response-model", content: [{ type: "text", text: "answer" }] }));
    const receipt = vi.fn();
    await expect(apiLlm({ env, fetcher })("prompt", receipt)).resolves.toBe("answer");
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(receipt).toHaveBeenCalledExactlyOnceWith({ provider: "anthropic", model: "response-model", seconds: expect.any(Number) });
  });

  it("aborts a stalled response body", async () => {
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init?.signal;
      return new Response(new ReadableStream({ start(controller) {
        signal?.addEventListener("abort", () => controller.error(new Error("private details")), { once: true });
      } }));
    });
    await expect(apiLlm({ env, fetcher, timeoutMs: 20 })("prompt")).rejects.toThrow(/^Anthropic Messages API timed out$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

it("does not leak transport errors, malformed bodies or refusal text", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("private details"))
    .mockResolvedValueOnce(new Response("private details"))
    .mockResolvedValueOnce(Response.json({ stop_reason: "refusal", content: [{ type: "text", text: "private details" }] }))
    .mockResolvedValueOnce(Response.json({ content: [{ type: "text", text: "  " }] }));
  const generate = apiLlm({ env, fetcher });
  await expect(generate("prompt")).rejects.toThrow(/^Anthropic Messages API request failed$/);
  await expect(generate("prompt")).rejects.toThrow(/^Anthropic Messages API returned an unreadable response$/);
  await expect(generate("prompt")).rejects.toThrow(/^Anthropic Messages API refused the request$/);
  await expect(generate("prompt")).rejects.toThrow(/^Anthropic Messages API returned no text$/);
});
