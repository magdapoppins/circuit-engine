// MCP tool firstack_check: the caller's own KiCad netlist and own firmware, run together (POST /api/v1/check).
// The stdio server runs on the caller's machine, so the netlist and the firmware may be given as paths. A KiCad
// schematic (.kicad_sch) is turned into the netlist first by POST /api/v1/import/schematic (free).
import { readFileSync } from "node:fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFirmwareDir, renderText, type CheckResult } from "../lib/check/check";
import type { Config, ToolOutcome } from "./client";

export interface CheckArgs {
  netlist?: string;
  netlist_path?: string;
  schematic?: string;
  schematic_path?: string;
  firmware_files?: { path: string; content: string }[];
  firmware_dir?: string;
  mcu_ref?: string;
  parts: Record<string, string>;
}

export const CHECK_DESCRIPTION =
  "Use this before fabrication when you already have a KiCad netlist or schematic (.kicad_sch) and ESP32 Arduino/PlatformIO firmware and want to see whether they agree with the datasheet in simulation. You pay 20 credits only on contact; on HTTP 402 show the human the checkout link and wait for funds before retrying.";

export const checkSchema = {
  netlist_path: z.string().optional().describe("Path to the KiCad netlist (.net, S-expression)."),
  netlist: z.string().optional().describe("The netlist text, instead of netlist_path."),
  schematic_path: z.string().optional().describe("Path to a single-sheet KiCad schematic (.kicad_sch), instead of a netlist; imported for free."),
  schematic: z.string().optional().describe("The .kicad_sch text, instead of schematic_path."),
  firmware_dir: z.string().optional().describe("Path to the Arduino sketch directory or PlatformIO project."),
  firmware_files: z.array(z.object({ path: z.string(), content: z.string() })).max(60).optional().describe("The firmware sources, instead of firmware_dir."),
  mcu_ref: z.string().optional().describe("Reference of the ESP32 module (e.g. U2). Found from the netlist when omitted."),
  parts: z.record(z.string(), z.string()).describe('Reference to manufacturer part number, e.g. {"U3": "TMP117"}.'),
};

export async function firstAckCheck(cfg: Config, args: CheckArgs): Promise<ToolOutcome> {
  let netlist: string;
  let files: { path: string; content: string }[];
  try {
    netlist = args.netlist ?? (args.netlist_path ? readFileSync(args.netlist_path, "utf8") : "");
    files = args.firmware_files ?? (args.firmware_dir ? readFirmwareDir(args.firmware_dir) : []);
    if (!netlist && (args.schematic || args.schematic_path)) {
      const schematic = args.schematic ?? readFileSync(args.schematic_path!, "utf8");
      const imported = await importSchematic(cfg, schematic, args.schematic_path);
      if ("error" in imported) return { text: `The schematic could not be imported: ${imported.error}`, isError: true };
      netlist = imported.netlist;
    }
  } catch (error) {
    return { text: `Could not read the input: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
  if (!netlist) return { text: "Give netlist_path, netlist, schematic_path or schematic.", isError: true };
  if (!files.length) return { text: "Give firmware_dir or firmware_files (.ino, .cpp, .h).", isError: true };
  const timeout = AbortSignal.timeout(cfg.pollTimeoutMs ?? 280_000);
  let response: Response;
  try {
    response = await (cfg.fetch ?? fetch)(`${cfg.baseUrl}/api/v1/check`, {
      method: "POST",
      redirect: "error",
      headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" },
      body: JSON.stringify({ netlist, firmware_files: files, parts: args.parts, ...(args.mcu_ref ? { mcu_ref: args.mcu_ref } : {}) }),
      signal: cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout,
    });
  } catch (error) {
    return { text: `The check request did not complete (${error instanceof Error ? error.message : String(error)}). It may have been charged: read firstack_balance before sending it again.`, isError: true };
  }
  const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (response.status === 402 && body) {
    return { text: `Payment required: the check costs ${String(body.required)} credits and the balance is ${String(body.balance)}. Nothing was debited. Ask the human to pay at ${String(body.checkout_url)}, wait with firstack_balance, then call firstack_check again with the same arguments.`, isError: true, data: { status: "payment_required", required: body.required, balance: body.balance, checkout_url: body.checkout_url } };
  }
  const check = body?.check as CheckResult | undefined;
  if (!response.ok || !check) {
    const message = (body?.error as { message?: string } | undefined)?.message ?? `HTTP ${response.status}`;
    return { text: `CIRCUIT ENGINE check failed: ${message}`, isError: true, data: body ?? undefined };
  }
  const ledger = body?.ledger as { credits?: number; reversed?: boolean; debit_tx?: string | null } | undefined;
  const money = !ledger?.debit_tx ? "Not charged." : ledger.reversed ? `Not charged: the debit of ${ledger.credits} credits was reversed (a check is paid only when it passes).` : `Charged ${ledger.credits} credits.`;
  // A full readable report when the server sent every field; otherwise the summary and findings.
  const text = check.board && check.firmware ? renderText(check) : [check.summary, ...(check.cannot_judge ?? []).map((line) => `- ${line}`)].join("\n");
  return { text: `${text}\n\n${money}`, isError: false, data: { verdict: check.verdict, summary: check.summary, findings: check.findings, cannot_judge: check.cannot_judge, examples: check.examples ?? null, firmware: check.firmware ?? null, board: check.board ?? null, ledger: ledger ?? null } };
}

/** POST /api/v1/import/schematic: one KiCad sheet to the netlist the check reads. Free. */
async function importSchematic(cfg: Config, schematic: string, path?: string): Promise<{ netlist: string } | { error: string }> {
  const name = path?.split(/[\\/]/).pop();
  const response = await (cfg.fetch ?? fetch)(`${cfg.baseUrl}/api/v1/import/schematic`, {
    method: "POST",
    redirect: "error",
    headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" },
    body: JSON.stringify({ schematic, ...(name && /^[\w.-]{1,120}$/.test(name) ? { file_name: name } : {}) }),
    signal: cfg.signal ? AbortSignal.any([cfg.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
  });
  const body = (await response.json().catch(() => null)) as { netlist?: unknown; error?: { message?: string } } | null;
  if (response.ok && typeof body?.netlist === "string") return { netlist: body.netlist };
  return { error: body?.error?.message ?? `HTTP ${response.status}` };
}

export function registerCheckTool(server: McpServer, cfg: Config, reply: (outcome: ToolOutcome) => { content: { type: "text"; text: string }[]; isError: boolean }) {
  server.registerTool("firstack_check", { description: CHECK_DESCRIPTION, inputSchema: checkSchema, annotations: { idempotentHint: false } }, async (args, { signal }) => reply(await firstAckCheck({ ...cfg, signal }, args as CheckArgs)));
}
