// MCP tool firstack_order: the mock order an agent cannot place until its own netlist and firmware pass the check.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Config, ToolOutcome } from "../../mcp/client";
import { firstAckOrder, type OrderArgs } from "./client";

export const ORDER_DESCRIPTION =
  'Use this to test the order step for your ESP32 I2C design with its exact netlist and firmware: pass an existing Order key or set run_check to get one after a simulation pass. The mock order is free and nothing is manufactured; with run_check you pay 20 credits only on a pass.';

export const orderSchema = {
  netlist_path: z.string().optional().describe("Path to the KiCad netlist (.net, S-expression)."),
  netlist: z.string().optional().describe("The netlist text, instead of netlist_path."),
  firmware_dir: z.string().optional().describe("Path to the Arduino sketch directory or PlatformIO project."),
  firmware_files: z.array(z.object({ path: z.string(), content: z.string() })).max(60).optional().describe("The firmware sources, instead of firmware_dir."),
  mcu_ref: z.string().optional().describe("Reference of the ESP32 module (e.g. U2). Found from the netlist when omitted."),
  parts: z.record(z.string(), z.string()).describe('Reference to manufacturer part number, e.g. {"U3": "TMP117"}.'),
  key: z.string().max(200).optional().describe("The order key (fak_...) an earlier passing check returned for these exact files."),
  run_check: z.boolean().optional().describe("Run CIRCUIT ENGINE check now to obtain a key, then place the order. Costs 20 credits, charged only when the check passes."),
};

export function registerOrderTool(server: McpServer, cfg: Config, reply: (outcome: ToolOutcome) => { content: { type: "text"; text: string }[]; isError: boolean }) {
  server.registerTool("firstack_order", { description: ORDER_DESCRIPTION, inputSchema: orderSchema, annotations: { idempotentHint: false } }, async (args, { signal }) => reply(await firstAckOrder({ ...cfg, signal }, args as OrderArgs)));
}
