import { expect, it, vi } from "vitest";
import { defaultLlm, llmBackend } from "../src/lib/driver/generate";
import { verdaLlm } from "../src/lib/driver/llm-verda";

const env = { DRIVER_LLM: "verda", VERDA_INFERENCE_API_KEY: "mock-key" };
const reply = (text: string) => Response.json({ choices: [{ message: { content: text } }] });

it("DRIVER_LLM=verda wins over a command or an Anthropic key", () => {
  expect(llmBackend({ ...env, DRIVER_LLM_CMD: "custom", ANTHROPIC_API_KEY: "k" })).toBe("verda");
});

it("sends one OpenAI-compatible request with reasoning high to Verda Inference", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(reply("files"));
  await expect(verdaLlm({ env, fetcher })("prompt")).resolves.toBe("files");
  const [url, init] = fetcher.mock.calls[0];
  expect(url).toBe("https://inference.verda.com/v1/chat/completions");
  expect(init).toMatchObject({ method: "POST", redirect: "error", headers: { authorization: "Bearer mock-key" } });
  expect(JSON.parse(String(init?.body))).toEqual({
    model: "deepseek-4-1-flash-1017", messages: [{ role: "user", content: "prompt" }], max_tokens: 32_000, reasoning_effort: "high",
  });
});

it("retries once without reasoning when the model rejects it, and hides error bodies", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("private", { status: 400 }))
    .mockResolvedValueOnce(reply("plain"))
    .mockResolvedValueOnce(new Response("private details", { status: 401 }));
  const generate = verdaLlm({ env: { ...env, DRIVER_LLM_MODEL: "glm-5-4" }, fetcher });
  await expect(generate("p")).resolves.toBe("plain");
  expect(JSON.parse(String(fetcher.mock.calls[1][1]?.body))).toEqual({ model: "glm-5-4", messages: [{ role: "user", content: "p" }], max_tokens: 32_000 });
  await expect(generate("p")).rejects.toThrow(/^Verda Inference returned HTTP 401$/);
});

it("shares a three-request budget between compatibility fallback and transient retries", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "0" } }))
    .mockResolvedValueOnce(new Response(null, { status: 503, headers: { "retry-after": "0" } }));
  const receipt = vi.fn();
  await expect(verdaLlm({ env, fetcher })("prompt", receipt)).rejects.toThrow(/^Verda Inference returned HTTP 503$/);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(fetcher.mock.calls.slice(1).map(([, init]) => JSON.parse(String(init?.body)).reasoning_effort)).toEqual([undefined, undefined]);
  expect(receipt).not.toHaveBeenCalled();
});

it("retries both 429 and 5xx, then emits just the successful receipt", async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "0" } }))
    .mockResolvedValueOnce(new Response(null, { status: 502, headers: { "retry-after": "0" } }))
    .mockResolvedValueOnce(Response.json({ model: "response-model", choices: [{ message: { content: "files" } }] }));
  const receipt = vi.fn();
  await expect(verdaLlm({ env, fetcher })("prompt", receipt)).resolves.toBe("files");
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(receipt).toHaveBeenCalledExactlyOnceWith({ provider: "verda", model: "response-model", seconds: expect.any(Number) });
});

it("attributes a successful response with model and provider-reported token counts", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
    model: "response-model", usage: { prompt_tokens: 31, completion_tokens: 19, total_tokens: 50 },
    choices: [{ message: { content: "files" } }],
  }));
  const receipt = vi.fn();
  await expect(verdaLlm({ env, fetcher })("prompt", receipt)).resolves.toBe("files");
  expect(receipt).toHaveBeenCalledExactlyOnceWith({ provider: "verda", model: "response-model", seconds: expect.any(Number), tokens_in: 31, tokens_out: 19, tokens: 50 });
});

it("does not infer a model from configuration or attribute an error response", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(reply("files")).mockResolvedValueOnce(new Response(null, { status: 401 }));
  const receipt = vi.fn();
  const generate = verdaLlm({ env, fetcher });
  await expect(generate("prompt", receipt)).resolves.toBe("files");
  await expect(generate("prompt", receipt)).rejects.toThrow("HTTP 401");
  expect(receipt).not.toHaveBeenCalled();
});

it("reports a missing key without calling out", async () => {
  await expect(defaultLlm({ DRIVER_LLM: "verda" })("prompt")).rejects.toThrow("requires VERDA_INFERENCE_API_KEY");
});

it("a reply cut off at the token limit is an error, not a partial driver", async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: "length", message: { content: "=== FILE: DeviceX.h ===" } }] }));
  await expect(verdaLlm({ env, fetcher })("p")).rejects.toThrow(/^Verda Inference reached its output limit$/);
});
