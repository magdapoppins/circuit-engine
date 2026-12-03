// MCP tools firstack_parts, firstack_part and firstack_alternatives: the library's read model for agents
// (GET /api/v1/parts, /parts/:mpn, /parts/:mpn/alternatives).
// Read only, no credits. An agent looks here before asking for a kit or a check.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config, ToolOutcome } from "../../mcp/client";
import type { Part, PartSummary } from "./types";

export const PARTS_DESCRIPTION =
  "List the parts CIRCUIT ENGINE knows (I2C sensors for ESP32): status (proven | not proven | cannot judge | not run), what each measures, its I2C address, and the price to run a kit or a check. Filter with q (part number or function such as \"humidity\"), status, category. Read only, free. Call it before firstack_kit to see whether a part already has a proven kit; \"proven\" means firmware and wiring agree with the datasheet in simulation, never that a board will work.";
export const PART_DESCRIPTION =
  "One part as CIRCUIT ENGINE knows it: facts read from the manufacturer's datasheet, each with its source link and how it was agreed (votes | settled by run | disputed; disputed facts are not used), driver file names, the last gate verdict with its evidence and simulated bus trace, the mutation score (planted driver faults rejected), your runs with their credit lines, and stored correction proposals. Read only, free. Driver files come with firstack_kit and a kept debit.";

export const ALTERNATIVES_DESCRIPTION =
  "Library parts that could replace this one (a second source, or a part going out of stock), best fit first: drop-in (same package, pins, address, supply and registers), footprint (fits, but the driver needs changes) or functional (same job, different footprint). Each comes with the datasheet fact checks behind its level. A comparison of stored facts, not a run: run firstack_kit or firstack_check on the replacement before relying on it. Read only, free.";

export const partsSchema = {
  q: z.string().max(80).optional().describe("Part number or function, e.g. TMP117 or humidity."),
  status: z.enum(["proven", "not proven", "cannot judge", "not run"]).optional(),
  category: z.string().max(40).optional(),
};
export const partSchema = { mpn: z.string().max(60).refine((s) => s.trim().length > 0).describe("Exact manufacturer part number.") };

async function get(cfg: Config, path: string): Promise<{ status: number; body: Record<string, unknown> | null }> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await (cfg.fetch ?? fetch)(cfg.baseUrl + path, { redirect: "error", headers: { "x-api-key": cfg.apiKey }, signal: cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout });
  const parsed: unknown = await response.json().catch(() => null);
  return { status: response.status, body: parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null };
}

const failed = (status: number, what: string): ToolOutcome => ({ text: `CIRCUIT ENGINE API HTTP ${status}: ${what}`, isError: true, data: { http_status: status } });

export async function firstAckParts(cfg: Config, args: { q?: string; status?: string; category?: string } = {}): Promise<ToolOutcome> {
  const query = new URLSearchParams(Object.entries(args).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !!entry[1].trim()));
  const answer = await get(cfg, `/api/v1/parts${query.size ? `?${query}` : ""}`);
  if (answer.status !== 200 || !Array.isArray(answer.body?.parts)) return failed(answer.status, "the library could not be read.");
  const parts = answer.body.parts as PartSummary[];
  const lines = parts.map((part) => `${part.mpn}: ${part.status}; ${part.measures.join(", ") || "no reading stored"}; ${part.address ?? (part.addresses.slice(0, 4).join(", ") || "address not read")}; kit ${part.price.kit.credits} credits on a pass`);
  return { text: [`${parts.length} of ${String(answer.body.total)} parts.`, ...lines].join("\n"), isError: false, data: { count: parts.length, total: answer.body.total, parts } };
}

export async function firstAckPart(cfg: Config, args: { mpn: string }): Promise<ToolOutcome> {
  const answer = await get(cfg, `/api/v1/parts/${encodeURIComponent(args.mpn.trim())}`);
  if (answer.status === 404) return { text: `${args.mpn} is not in the library. firstack_kit starts a kit run for it (charged only on a pass).`, isError: false, data: { status: "not_in_library", mpn: args.mpn } };
  const part = answer.body?.part as Part | undefined;
  if (answer.status !== 200 || !part) return failed(answer.status, "the part could not be read.");
  // The drawing is large and of no use to an agent; everything else is the read model as the page shows it.
  const data = { ...part, circuit: part.circuit ? { ...part.circuit, svg: null } : null };
  const disputed = part.facts.filter((fact) => fact.agreed === "disputed");
  return {
    text: [
      `${part.mpn} (${part.maker ?? "maker not read"}): ${part.status}. ${part.status_reason}`,
      `Facts: ${part.facts_count.agreed} agreed, ${part.facts_count.disputed} disputed${disputed.length ? ` (${disputed.map((fact) => fact.label).join(", ")})` : ""}. Datasheet: ${part.datasheet.url ?? "not recorded"}.`,
      part.mutation ? `Mutation score: ${part.mutation.rejected} of ${part.mutation.planted} planted driver faults rejected.` : "Mutation score: not measured.",
      `Runs recorded: ${part.run_history.length}. A pass means firmware and wiring agree with the datasheet in simulation; nothing ran on a real board.`,
    ].join("\n"),
    isError: false,
    data: data as unknown as Record<string, unknown>,
  };
}

export async function firstAckAlternatives(cfg: Config, args: { mpn: string }): Promise<ToolOutcome> {
  const answer = await get(cfg, `/api/v1/parts/${encodeURIComponent(args.mpn.trim())}/alternatives`);
  if (answer.status === 404) return { text: `${args.mpn} is not in the library, so there is nothing to compare. firstack_kit starts a kit run for it (charged only on a pass).`, isError: false, data: { status: "not_in_library", mpn: args.mpn } };
  const alternatives = answer.body?.alternatives;
  if (answer.status !== 200 || !Array.isArray(alternatives)) return failed(answer.status, "the alternatives could not be read.");
  const rows = alternatives as { mpn: string; level: string; status: string; checks: { name: string; result: string; detail: string }[] }[];
  const lines = rows.map((alt) => `${alt.mpn}: ${alt.level} (library status ${alt.status}); ${alt.checks.filter((check) => check.result !== "match").map((check) => `${check.name} ${check.result}`).join(", ") || "every stored fact matches"}`);
  return {
    text: [rows.length ? `${rows.length} alternative${rows.length === 1 ? "" : "s"} for ${args.mpn}, best fit first:` : `No library part replaces ${args.mpn} on stored facts.`, ...lines, String(answer.body?.basis ?? "")].filter(Boolean).join("\n"),
    isError: false,
    data: { mpn: args.mpn, alternatives: rows, basis: answer.body?.basis },
  };
}

export function registerPartTools(server: McpServer, cfg: Config, reply: (outcome: ToolOutcome) => { content: { type: "text"; text: string }[]; isError: boolean }) {
  server.registerTool("firstack_parts", { description: PARTS_DESCRIPTION, inputSchema: partsSchema, annotations: { readOnlyHint: true } }, async (args, { signal }) => reply(await firstAckParts({ ...cfg, signal }, args)));
  server.registerTool("firstack_part", { description: PART_DESCRIPTION, inputSchema: partSchema, annotations: { readOnlyHint: true } }, async (args, { signal }) => reply(await firstAckPart({ ...cfg, signal }, args)));
  server.registerTool("firstack_alternatives", { description: ALTERNATIVES_DESCRIPTION, inputSchema: partSchema, annotations: { readOnlyHint: true } }, async (args, { signal }) => reply(await firstAckAlternatives({ ...cfg, signal }, args)));
}
