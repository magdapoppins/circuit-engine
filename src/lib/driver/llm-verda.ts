// Driver generation on Verda Inference (OpenAI-compatible chat completions, EU-hosted open-weight models).
// Selected with DRIVER_LLM=verda; measurements behind the default model are in docs/verda.md.
import { appendFileSync } from "node:fs";
import type { Generate } from "./generate";
import { DEFAULT_LLM_TIMEOUT_MS, responseReceipt } from "./llm-api";
import { ModelHttpError, ModelRequestError, ModelTimeoutError, modelRequestFailure, retryModel } from "./model-retry";

const COMPLETIONS_URL = "https://inference.verda.com/v1/chat/completions";
export const DEFAULT_VERDA_MODEL = "deepseek-4-1-flash-1017";
export const VERDA_MAX_TOKENS = 32_000;

interface VerdaOptions {
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

export function verdaLlm({ env = process.env, fetcher = fetch, timeoutMs = DEFAULT_LLM_TIMEOUT_MS }: VerdaOptions = {}): Generate {
  return async (prompt, onReceipt) => {
    const key = env.VERDA_INFERENCE_API_KEY?.trim();
    if (!key) throw new ModelRequestError("Verda Inference requires VERDA_INFERENCE_API_KEY");
    const model = env.DRIVER_LLM_MODEL?.trim() || env.VERDA_MODEL?.trim() || DEFAULT_VERDA_MODEL;
    type Completion = {
      choices?: { finish_reason?: unknown; message?: { content?: unknown } }[];
      model?: unknown;
      usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown };
    } | null;
    let body: Completion;
    let seconds: number;
    let requests = 0;
    let withReasoning = true;
    try {
      ({ body, seconds } = await retryModel({ provider: "verda", timeoutMs, canRetry: () => requests < 3, attempt: async (signal) => {
        const call = async () => {
          signal.throwIfAborted();
          const started = performance.now();
          requests++;
          try {
            const response = await fetcher(COMPLETIONS_URL, {
              method: "POST",
              headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
              redirect: "error",
              body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: VERDA_MAX_TOKENS, ...(withReasoning ? { reasoning_effort: "high" } : {}) }),
              signal,
            });
            signal.throwIfAborted();
            return { response, started };
          } catch (error) {
            throw modelRequestFailure(error, signal, "Verda Inference request failed");
          }
        };
        let { response, started } = await call();
        // Models that reject the reasoning field get a plain request, counted in the same three-request budget.
        if (response.status === 400 && withReasoning && requests < 3) {
          void response.body?.cancel().catch(() => {});
          withReasoning = false;
          ({ response, started } = await call());
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new ModelHttpError(response.status, response.headers.get("retry-after"));
        }
        let parsed: Completion;
        try {
          parsed = await response.json();
        } catch (error) {
          throw modelRequestFailure(error, signal, "Verda Inference returned an unreadable response");
        }
        return { body: parsed, seconds: (performance.now() - started) / 1000 };
      } }));
    } catch (error) {
      if (error instanceof ModelHttpError) throw new ModelRequestError(`Verda Inference returned HTTP ${error.status}`);
      if (error instanceof ModelTimeoutError) throw new ModelTimeoutError("Verda Inference timed out");
      throw error;
    }
    // Opt-in receipt for measurements (docs/verda.md): model, tokens and seconds of each call, one JSON line.
    if (env.VERDA_USAGE_LOG?.trim()) {
      const line = { model: body?.model ?? model, tokens_in: body?.usage?.prompt_tokens ?? null, tokens_out: body?.usage?.completion_tokens ?? null, seconds: Math.round(seconds * 10) / 10, finish: body?.choices?.[0]?.finish_reason ?? null };
      try {
        appendFileSync(env.VERDA_USAGE_LOG.trim(), `${JSON.stringify(line)}\n`);
      } catch {
        // a receipt that cannot be written never fails the generation
      }
    }
    if (body?.choices?.[0]?.finish_reason === "length") throw new ModelRequestError("Verda Inference reached its output limit");
    const text = body?.choices?.[0]?.message?.content;
    if (typeof text !== "string" || !text.trim()) throw new ModelRequestError("Verda Inference returned no text");
    const usage = body?.usage;
    const receipt = responseReceipt("verda", body?.model, seconds, usage?.prompt_tokens, usage?.completion_tokens, usage?.total_tokens);
    if (receipt) onReceipt?.(receipt);
    return text;
  };
}
