// Vision backends behind one interface. (a) "openai": any OpenAI-compatible chat-completions endpoint that takes
// images (what vLLM serves on a GPU box, and what Verda Inference speaks). (b) "cli": a stand-in that asks the
// local `claude -p` to look at the PNG files, so the feature can be built and measured before a GPU endpoint
// exists. Everything the stand-in produces is labelled as not GPU work.
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ModelHttpError, modelRequestFailure, retryModel } from "../driver/model-retry";
import { stageSignal } from "../run-stage";
import { runTool } from "../run-tool";
import { STAND_IN_LABEL, type PageImage, type Provider, type Usage, type VisionBackend } from "./types";

type Env = Record<string, string | undefined>;

export const VERDA_INFERENCE_URL = "https://inference.verda.com/v1";
export const DEFAULT_OPENAI_MODELS = ["kimi-k3-1-pro", "glm-5-4"];
export const DEFAULT_CLI_MODELS = ["claude-sonnet-5-5"];

export type { Provider };

export interface ReaderConfig {
  backend: "openai" | "cli";
  provider: Provider;
  label: string;
  baseUrl: string;
  apiKey: string;
  models: string[];
  concurrency: number;
  readingsPerModel: number;
  temperature: number;
  gpu?: string;
}

const listOf = (value: string | undefined) => (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** READER_BACKEND decides; unset, an endpoint or key in the environment selects "openai", otherwise the stand-in. */
export function readerConfig(env: Env = process.env): ReaderConfig {
  const apiKey = env.READER_API_KEY?.trim() || env.VERDA_INFERENCE_API_KEY?.trim() || "";
  const explicit = env.READER_BACKEND?.trim();
  const backend: "openai" | "cli" = explicit === "openai" || explicit === "cli" ? explicit : apiKey || env.READER_BASE_URL?.trim() ? "openai" : "cli";
  const baseUrl = (env.READER_BASE_URL?.trim() || VERDA_INFERENCE_URL).replace(/\/+$/, "");
  const named = env.READER_PROVIDER?.trim();
  const provider: Provider =
    backend === "cli" ? "stand-in"
    : named === "verda-gpu" || named === "verda-inference" ? named
    : baseUrl === VERDA_INFERENCE_URL ? "verda-inference"
    : "openai-compatible";
  const models = listOf(env.READER_MODELS);
  return {
    backend,
    provider,
    label: backend === "cli" ? STAND_IN_LABEL : `${provider} (${new URL(baseUrl).host})`,
    baseUrl,
    apiKey,
    models: models.length ? models : backend === "cli" ? DEFAULT_CLI_MODELS : DEFAULT_OPENAI_MODELS,
    concurrency: Math.max(1, Number(env.READER_CONCURRENCY) || (backend === "cli" ? 4 : 16)),
    readingsPerModel: Math.max(1, Number(env.READER_READINGS) || 3),
    temperature: Number.isFinite(Number(env.READER_TEMPERATURE)) && env.READER_TEMPERATURE ? Number(env.READER_TEMPERATURE) : 0.6,
    // A hardware description is the operator's statement about their own endpoint; the stand-in never carries one.
    gpu: backend === "openai" ? env.READER_GPU?.trim() || undefined : undefined,
  };
}

/** At most `limit` tasks at once, shared by every model of a run, so a GPU server sees a full batch. */
export function limiter(limit: number): <T>(work: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (work) => {
    if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await work();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

/** First complete JSON object in a model's answer: fenced, bare, or with words (even braces) after it. */
export function parseJsonAnswer(text: string): Record<string, unknown> {
  const start = text.indexOf("{");
  if (start < 0) throw new Error("the reading returned no JSON object");
  let depth = 0;
  let inString = false;
  let end = -1;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("the reading returned an unfinished JSON object");
  const parsed: unknown = JSON.parse(text.slice(start, end + 1));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("the reading returned no JSON object");
  return parsed as Record<string, unknown>;
}

const SYSTEM =
  "You read pages of an electronic component datasheet that are given to you as images. Report only what is printed on these pages. " +
  "Never use what you remember about any part. When the pages do not state something, use an empty string, 0, false or an empty list as the schema allows.";

export function instruction(question: string, schema: Record<string, unknown>, pages: PageImage[]): string {
  return [
    question,
    `The images are datasheet pages ${pages.map((p) => p.n).join(", ")}, in that order.`,
    "Answer with ONE JSON object that matches this JSON Schema, and nothing else (no markdown, no commentary):",
    JSON.stringify(schema),
  ].join("\n\n");
}

// ---------- (a) OpenAI-compatible endpoint ----------

/** Per-model request extras. Reasoning models are asked for little reasoning: a reading is a look-up, not a proof. */
export function modelExtras(model: string, env: Env = process.env): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  const effort = env.READER_REASONING_EFFORT?.trim();
  if (effort) extras.reasoning_effort = effort;
  else if (/^kimi-/.test(model)) extras.reasoning_effort = "low";
  return extras;
}

interface ChatAnswer {
  choices?: { message?: { content?: unknown } }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { image_tokens?: number } };
  error?: { message?: string };
}

export function openaiBackend(config: ReaderConfig, model: string, options: { fetcher?: typeof fetch; env?: Env; timeoutMs?: number } = {}): VisionBackend {
  const fetcher = options.fetcher ?? fetch;
  const env = options.env ?? process.env;
  const budget = Number(env.READER_MAX_TOKENS);
  const maxTokens = Number.isSafeInteger(budget) && budget > 0 ? budget : 12_000;
  /** Structured output where the server has it (vLLM does); a server that refuses the field is asked again without. */
  let structured = true;
  return {
    kind: "openai",
    label: config.label,
    model,
    async read(pageImages, question, schema) {
      stageSignal()?.throwIfAborted();
      const started = Date.now();
      const content: unknown[] = [{ type: "text", text: instruction(question, schema, pageImages) }];
      for (const page of pageImages) {
        content.push({ type: "text", text: `Page ${page.n}:` });
        content.push({ type: "image_url", image_url: { url: `data:image/png;base64,${readFileSync(page.png).toString("base64")}` } });
      }
      let requests = 0;
      const parsed = await retryModel({ provider: config.provider, timeoutMs: options.timeoutMs ?? 300_000, canRetry: () => requests < 3, attempt: async (signal) => {
        const ask = async (withSchema: boolean) => {
          signal.throwIfAborted();
          requests++;
          try {
            const response = await fetcher(`${config.baseUrl}/chat/completions`, {
              method: "POST",
              headers: { "content-type": "application/json", ...(config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {}) },
              body: JSON.stringify({
                model,
                temperature: config.temperature,
                max_tokens: maxTokens,
                messages: [{ role: "system", content: SYSTEM }, { role: "user", content }],
                ...(withSchema ? { response_format: { type: "json_schema", json_schema: { name: "datasheet_reading", schema } } } : {}),
                ...modelExtras(model, options.env),
              }),
              redirect: "error",
              signal,
            });
            signal.throwIfAborted();
            return response;
          } catch (error) {
            throw modelRequestFailure(error, signal, "vision endpoint request failed");
          }
        };
        const withSchema = structured;
        let response = await ask(withSchema);
        if (withSchema && (response.status === 400 || response.status === 422) && requests < 3) {
          void response.body?.cancel().catch(() => {});
          structured = false;
          response = await ask(false);
        }
        if (!response.ok) {
          void response.body?.cancel().catch(() => {});
          throw new ModelHttpError(response.status, response.headers.get("retry-after"));
        }
        try {
          return await response.json() as ChatAnswer;
        } catch (error) {
          throw modelRequestFailure(error, signal, "vision endpoint returned an unreadable response");
        }
      } });
      const message = parsed.choices?.[0]?.message?.content;
      const text = typeof message === "string" ? message : Array.isArray(message) ? message.map((part) => (part as { text?: string }).text ?? "").join("") : "";
      const usage: Usage = {
        prompt_tokens: parsed.usage?.prompt_tokens ?? 0,
        completion_tokens: parsed.usage?.completion_tokens ?? 0,
        seconds: (Date.now() - started) / 1000,
      };
      const imageTokens = parsed.usage?.prompt_tokens_details?.image_tokens;
      if (typeof imageTokens === "number") usage.image_tokens = imageTokens;
      return { facts: parseJsonAnswer(text), usage };
    },
  };
}

// ---------- (b) stand-in: the local `claude -p` looks at the PNG files ----------

export const DEFAULT_CLI_CMD = "claude -p --tools Read --allowedTools Read --output-format json --strict-mcp-config --setting-sources '' --disable-slash-commands --max-turns 24";

interface CliAnswer {
  result?: string;
  is_error?: boolean;
  usage?: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number; output_tokens?: number };
}

export function cliBackend(config: ReaderConfig, model: string, options: { command?: string; timeoutMs?: number } = {}): VisionBackend {
  const command = options.command ?? process.env.READER_CLI_CMD?.trim() ?? DEFAULT_CLI_CMD;
  return {
    kind: "cli",
    label: STAND_IN_LABEL,
    model,
    async read(pageImages, question, schema) {
      stageSignal()?.throwIfAborted();
      const started = Date.now();
      // A directory that holds these pages and nothing else: the model has no other file to look at.
      const dir = mkdtempSync(join(tmpdir(), "reader-cli-"));
      try {
        for (const page of pageImages) copyFileSync(page.png, join(dir, basename(page.png)));
        const prompt = [
          SYSTEM,
          `First look at every one of these image files with the Read tool, in this order: ${pageImages.map((p) => `${basename(p.png)} (page ${p.n})`).join(", ")}. They are in the current directory. Read nothing else.`,
          instruction(question, schema, pageImages),
        ].join("\n\n");
        const { code, output, missing } = await runTool("read datasheet pages (command)", "sh", ["-c", `${command} --model ${JSON.stringify(model)}`], {
          cwd: dir, timeoutMs: options.timeoutMs ?? 600_000, stdin: prompt, captureStderr: false,
        });
        if (missing) throw new Error("the stand-in command could not start");
        if (code !== 0 && !output.trim()) throw new Error(`the stand-in command exited with ${code}`);
        const answer = JSON.parse(output) as CliAnswer;
        if (answer.is_error || typeof answer.result !== "string") throw new Error("the stand-in reading ended in an error");
        const u = answer.usage ?? {};
        return {
          facts: parseJsonAnswer(answer.result),
          usage: {
            prompt_tokens: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
            completion_tokens: u.output_tokens ?? 0,
            seconds: (Date.now() - started) / 1000,
          },
        };
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}

export function backendsFor(config: ReaderConfig): VisionBackend[] {
  return config.models.map((model) => (config.backend === "cli" ? cliBackend(config, model) : openaiBackend(config, model)));
}
