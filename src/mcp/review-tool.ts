import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { MAX_ATO_LENGTH } from "../lib/kit/ato-review-parse";
import type { Config, ToolOutcome } from "./client";

type ReviewArgs = { mpn: string; ato: string };

export async function firstAckReview(cfg: Config, args: ReviewArgs): Promise<ToolOutcome> {
  const timeout = AbortSignal.timeout(cfg.pollTimeoutMs ?? 150_000);
  let response: Response;
  try {
    response = await (cfg.fetch ?? fetch)(`${cfg.baseUrl}/api/v1/review`, {
      method: "POST",
      redirect: "error",
      headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" },
      body: JSON.stringify(args),
      signal: cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout,
    });
  } catch {
    return { text: "The review request did not complete and may have been charged. Do not retry automatically; check firstack_balance and the ledger.", isError: true };
  }
  const body = await response.json().catch(() => null) as Record<string, unknown> | null;
  const data = { ...body, http_status: response.status };
  if (response.status === 402 && body) return {
    text: `Payment required: review costs ${String(body.credits_needed ?? body.required)} credits. Nothing was debited. Ask the human to fund it at ${String(body.checkout_url)}, wait with firstack_balance, then retry with the same arguments.`, isError: true, data,
  };
  if (response.status === 428 && body) return { text: `${String(body.next)} Run firstack_kit for this exact part, then retry if it passes.`, isError: true, data };
  const review = body?.review as { summary?: string } | undefined;
  if (!response.ok || !review?.summary) {
    const message = (body?.error as { message?: string } | undefined)?.message ?? `HTTP ${response.status}`;
    return { text: `CIRCUIT ENGINE review could not complete: ${message}`, isError: true, data };
  }
  const ledger = body?.ledger as { reversed?: boolean; credits?: number } | undefined;
  return { text: `${review.summary}\n${ledger?.reversed ? `Not charged: the ${ledger.credits} credit debit was reversed.` : `Charged ${ledger?.credits ?? 20} credits.`}`, isError: false, data };
}

export function registerReviewTool(server: McpServer, cfg: Config, reply: (o: ToolOutcome) => { content: { type: "text"; text: string }[]; isError: boolean }) {
  server.registerTool("firstack_review", {
    description: "Review a CIRCUIT ENGINE-emitted I²C module against a stored proven kit for the same part, then run its stored driver on a simulated bus wired as submitted. You pay 20 credits only on a pass. No order key is issued.",
    inputSchema: {
      mpn: z.string().trim().min(1).max(60).describe("Exact manufacturer part number of a stored proven CIRCUIT ENGINE kit."),
      ato: z.string().min(1).max(MAX_ATO_LENGTH).describe("CIRCUIT ENGINE-emitted module source, optionally hand-edited within the emitted subset."),
    },
    annotations: { idempotentHint: false },
  }, async (args, { signal }) => reply(await firstAckReview({ ...cfg, signal }, args)));
}
