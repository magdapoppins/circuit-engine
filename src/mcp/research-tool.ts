import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { partSchema } from "../lib/library/mcp";
import type { Config, ToolOutcome } from "./client";

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function get(cfg: Config, mpn: string, route: "research" | "atopile-package") {
  const timeout = AbortSignal.timeout(15_000);
  const signal = cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout;
  try {
    // Do not let URL dot-segment normalization change the endpoint being read.
    if (mpn === "." || mpn === "..") return { status: 400 };
    const response = await (cfg.fetch ?? fetch)(`${cfg.baseUrl}/api/v1/parts/${encodeURIComponent(mpn)}/${route}`, {
      method: "GET", redirect: "error", headers: { "x-api-key": cfg.apiKey }, signal,
    });
    const body = record(await response.json().catch(() => null));
    signal.throwIfAborted();
    return { status: response.status, body };
  } catch {
    return { status: null };
  }
}

type Answer = Awaited<ReturnType<typeof get>>;

function failed(answer: Answer, fallback: string, nextAction?: string): ToolOutcome {
  const error = record(answer.body?.error);
  const message = typeof error?.message === "string" ? error.message : fallback;
  return {
    text: `${answer.status === null ? "CIRCUIT ENGINE API request failed" : `CIRCUIT ENGINE API HTTP ${answer.status}`}: ${message}${nextAction ? ` ${nextAction}` : ""}`,
    isError: true,
    data: { http_status: answer.status, ...(error ? { error } : {}), ...(nextAction ? { next_action: nextAction } : {}) },
  };
}

export async function firstAckResearch(cfg: Config, args: { mpn: string; mcu?: "esp32" }): Promise<ToolOutcome> {
  const mpn = args.mpn.trim();
  const answer = await get(cfg, mpn, "research");
  if (answer.status === 404) {
    const safeMpn = mpn.replace(/\s+/gu, " ");
    const summary = `${safeMpn} has no stored CIRCUIT ENGINE research.`;
    const next_prompt = `Do not choose wiring or firmware constants for ${safeMpn}; no stored evidence was found. [CIRCUIT ENGINE library]\nNot yet proven: with the owner's approval, run firstack_kit (100 credits, kept only on a pass). [CIRCUIT ENGINE kit workflow]`;
    return { text: `${summary} ${next_prompt}`, isError: false, data: { mpn, mcu: args.mcu ?? "esp32", verdict: "not_proven", summary, next_prompt } };
  }
  const body = answer.body;
  if (answer.status !== 200 || !body || typeof body.mpn !== "string" || body.mcu !== "esp32" ||
      (body.verdict !== "proven" && body.verdict !== "not_proven") || typeof body.summary !== "string" || typeof body.next_prompt !== "string") {
    return failed(answer, "Stored research could not be read.");
  }
  return { text: `${body.mpn} (${body.verdict}): ${body.summary}`, isError: false, data: body };
}

export async function firstAckAtopilePackage(cfg: Config, args: { mpn: string }): Promise<ToolOutcome> {
  const mpn = args.mpn.trim();
  const answer = await get(cfg, mpn, "atopile-package");
  const files = record(answer.body?.files);
  if (answer.status === 200 && files && Object.values(files).every((file) => typeof file === "string")) {
    return { text: `${mpn}: ${Object.keys(files).length} atopile package files.`, isError: false, data: { files } };
  }
  const nextAction = answer.status === 403
    ? "If the human approves, run firstack_kit for this part (100 credits, kept only on a pass), then retry after a pass."
    : answer.status === 401
      ? "Set PARTS_DESK_API_KEY to a valid customer key and retry."
      : answer.status === 404 ? "Call firstack_research for this part to see the stored evidence or what to try next." : undefined;
  return failed(answer, "The atopile package could not be read.", nextAction);
}

export function registerResearchTools(
  server: McpServer, cfg: Config,
  reply: (outcome: ToolOutcome, textOnly?: boolean) => { content: { type: "text"; text: string }[]; isError: boolean },
) {
  server.registerTool("firstack_research", {
    description: "Read free stored CIRCUIT ENGINE research for an ESP32 part: verdict, evidence, and a suggested next prompt. Does not start a kit or return files.",
    inputSchema: { ...partSchema, mcu: z.literal("esp32").optional() },
    annotations: { readOnlyHint: true },
  }, async (args, { signal }) => reply(await firstAckResearch({ ...cfg, signal }, args), true));
  server.registerTool("firstack_atopile_package", {
    description: "Read stored atopile package files for a supported ESP32 part. Requires a proven kit run with a kept debit for this part; does not start a kit or spend credits.",
    inputSchema: partSchema,
    annotations: { readOnlyHint: true },
  }, async (args, { signal }) => reply(await firstAckAtopilePackage({ ...cfg, signal }, args)));
}
