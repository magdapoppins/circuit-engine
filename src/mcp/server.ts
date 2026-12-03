// Stdio MCP server. Env: PARTS_DESK_URL and PARTS_DESK_API_KEY.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { configFromEnv, firstAckBalance, firstAckKit, MUTATIONS, partsDeskDriver, type ToolOutcome } from "./client";

const cfg = configFromEnv();
const server = new McpServer({
  name: "firstack",
  title: "CIRCUIT ENGINE",
  description: "Check I2C wiring and firmware for ESP32 Arduino in simulation, or get a draft driver and circuit for an unfamiliar sensor.",
  version: "0.2.0",
});

const reply = (o: ToolOutcome, promptOnly = false) => ({
  content: [
    { type: "text" as const, text: o.data && !promptOnly ? `${o.text}\n\n${JSON.stringify(o.data)}` : o.text },
    // Clients that only forward MCP text still get the instructions with their citations.
    ...(promptOnly && typeof o.data?.next_prompt === "string" ? [{ type: "text" as const, text: o.data.next_prompt }] : []),
  ],
  isError: o.isError,
  ...(o.data ? { structuredContent: o.data } : {}),
});
const kitSchema = {
  mpn: z.string().max(60).refine((s) => s.trim().length > 0).describe("Exact manufacturer part number."),
  mutate: z.enum(MUTATIONS).optional().describe("Demo/testing only: change the circuit or driver before running the gate. Omit for a usable draft."),
  request_id: z.string().min(1).max(200).optional().describe("Omit on a first call. Only to resubmit a call whose submission was not confirmed: pass the request_id it returned; the same request_id is the same run and the same debit."),
};
const balanceSchema = {
  wait_seconds: z.number().int().min(0).max(300).optional().describe("Wait up to this many seconds for sufficient credits; default 0 (one check). Never submits a kit."),
  minimum_balance: z.number().int().nonnegative().optional().describe("Target credits; use the amount required by HTTP 402. Defaults to 1 if waiting, otherwise no target."),
};
const balanceDescription = "Use this to read your credits and ledger, or wait for enough credits after giving the human a checkout link. Checking the balance is free and cannot pay or submit a job.";

server.registerTool("firstack_kit", {
  description: "Use this when adding an unfamiliar I2C sensor to an ESP32 Arduino design and you need a draft circuit and driver checked together in simulation. You pay 100 credits only when the kit passes; on HTTP 402 show the human the checkout link and wait for funds before retrying.",
  inputSchema: kitSchema,
  annotations: { idempotentHint: false },
}, async (args, { signal }) => reply(await firstAckKit({ ...cfg, signal }, args)));

server.registerTool("firstack_balance", {
  description: balanceDescription,
  inputSchema: balanceSchema,
  annotations: { readOnlyHint: true },
}, async (args, { signal }) => reply(await firstAckBalance({ ...cfg, signal }, args)));

server.registerTool("parts_desk_driver", {
  description: "Use firstack_kit instead of this deprecated alias when you need an ESP32 I2C sensor kit. You pay 100 credits only when the kit passes.",
  inputSchema: {
    ...kitSchema,
    manufacturer: z.string().optional(),
    datasheet_url: z.url({ protocol: /^https?$/ }).optional().describe("Ignored for compatibility: the service finds the manufacturer datasheet itself."),
    target: z.string().optional().describe("The only supported target is esp32."),
    wait_seconds: balanceSchema.wait_seconds.describe("Ignored for compatibility; use firstack_balance instead."),
  },
  annotations: { idempotentHint: false },
}, async (args, { signal }) => reply(await partsDeskDriver({ ...cfg, signal }, args)));

server.registerTool("parts_desk_balance", {
  description: "Use firstack_balance instead of this deprecated alias to read credits or wait for funding. Checking the balance is free.",
  inputSchema: balanceSchema,
  annotations: { readOnlyHint: true },
}, async (args, { signal }) => reply(await firstAckBalance({ ...cfg, signal }, args)));

(await import("./check-tool")).registerCheckTool(server, cfg, reply);
(await import("./review-tool")).registerReviewTool(server, cfg, reply);
(await import("../lib/orderkey/mcp")).registerOrderTool(server, cfg, reply);
(await import("../lib/library/mcp")).registerPartTools(server, cfg, reply);
(await import("./research-tool")).registerResearchTools(server, cfg, reply);

await server.connect(new StdioServerTransport());
