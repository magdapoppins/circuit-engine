import type { GeneratorReceipt } from "../kit/provenance";
import type { Generate } from "./generate";
import { ModelHttpError, ModelRequestError, ModelTimeoutError, modelRequestFailure, retryModel } from "./model-retry";

const MESSAGES_URL = "https://api.anthropic.com/v1/messages";
export const DEFAULT_LLM_TIMEOUT_MS = 420_000;

interface ApiOptions {
  env?: Record<string, string | undefined>;
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

const tokenCount = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** Only response metadata: no prompts, handles, API configuration, or estimated usage. */
export function responseReceipt(provider: string, model: unknown, seconds: number, input: unknown, output: unknown, total?: unknown): GeneratorReceipt | undefined {
  if (typeof model !== "string" || !model.trim()) return undefined;
  const tokens_in = tokenCount(input);
  const tokens_out = tokenCount(output);
  const tokens = tokenCount(total) ?? (tokens_in === undefined || tokens_out === undefined ? undefined : tokenCount(tokens_in + tokens_out));
  return {
    provider, model: model.trim(), seconds,
    ...(tokens_in === undefined ? {} : { tokens_in }),
    ...(tokens_out === undefined ? {} : { tokens_out }),
    ...(tokens === undefined ? {} : { tokens }),
  };
}

/** HTTP attempts, body reads and backoff share one inference deadline. */
export function apiLlm({ env = process.env, fetcher = fetch, timeoutMs = DEFAULT_LLM_TIMEOUT_MS }: ApiOptions = {}): Generate {
  return async (prompt, onReceipt) => {
    const key = env.ANTHROPIC_API_KEY?.trim();
    if (!key) throw new ModelRequestError("Anthropic Messages API requires ANTHROPIC_API_KEY");
    const body = JSON.stringify({
      model: env.DRIVER_LLM_MODEL?.trim() || "claude-sonnet-5-5",
      max_tokens: 16_000,
      messages: [{ role: "user", content: prompt }],
    });
    try {
      const output = await retryModel({ provider: "anthropic", timeoutMs, attempt: async (signal) => {
        const started = performance.now();
        let response: Response;
        try {
          response = await fetcher(MESSAGES_URL, {
            method: "POST",
            headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
            // Never forward the key or prompt to a redirect target.
            redirect: "error",
            body,
            signal,
          });
        } catch (error) {
          throw modelRequestFailure(error, signal, "Anthropic Messages API request failed");
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new ModelHttpError(response.status, response.headers.get("retry-after"));
        }
        let message: { content?: unknown; stop_reason?: unknown; model?: unknown; usage?: { input_tokens?: unknown; output_tokens?: unknown } } | null;
        try {
          message = await response.json();
        } catch (error) {
          throw modelRequestFailure(error, signal, "Anthropic Messages API returned an unreadable response");
        }
        if (message?.stop_reason === "refusal") throw new ModelRequestError("Anthropic Messages API refused the request");
        if (message?.stop_reason === "max_tokens") throw new ModelRequestError("Anthropic Messages API reached its output limit");
        const text = Array.isArray(message?.content)
          ? message.content.flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("")
          : "";
        if (!text.trim()) throw new ModelRequestError("Anthropic Messages API returned no text");
        const receipt = responseReceipt("anthropic", message?.model, (performance.now() - started) / 1000, message?.usage?.input_tokens, message?.usage?.output_tokens);
        return { text, receipt };
      } });
      if (output.receipt) onReceipt?.(output.receipt);
      return output.text;
    } catch (error) {
      if (error instanceof ModelHttpError) throw new ModelRequestError(`Anthropic Messages API returned HTTP ${error.status}`);
      if (error instanceof ModelTimeoutError) throw new ModelTimeoutError("Anthropic Messages API timed out");
      throw error;
    }
  };
}
