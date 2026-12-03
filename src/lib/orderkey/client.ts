// The agent-facing flow, shared by the MCP tool firstack_order and `pnpm order`:
//   order -> 428 (no key) or 402 (fund the check) -> run the check -> fix failures -> key -> mock order accepted.
// It only calls this service's HTTP API with the customer's key; it cannot pay.
import { readFileSync } from "node:fs";
import { readFirmwareDir, renderText, type CheckResult } from "../check/check";
import type { Config, ToolOutcome } from "../../mcp/client";
import type { BusMcAdvisory } from "./electrical";
import { MOCK_NOTE, PASS_MEANS } from "./order";

export interface OrderArgs {
  netlist?: string;
  netlist_path?: string;
  firmware_files?: { path: string; content: string }[];
  firmware_dir?: string;
  mcu_ref?: string;
  parts: Record<string, string>;
  /** The order key a passing check returned. */
  key?: string;
  /** Run the check (20 credits, kept only on a pass) to get a key, then order with it. */
  run_check?: boolean;
}

type Json = Record<string, unknown>;

/** What the firmware put on the simulated bus, one line per transaction. */
export function busTrace(check: CheckResult, limit = 8): string[] {
  const hex = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;
  return (check.firmware?.transactions ?? []).slice(0, limit).map((t) => `  ${t.phase.padEnd(8)} ${t.direction} ${hex(t.address)} ${t.ack ? "ACK " : "NACK"}${t.bytes ? ` ${t.bytes}` : ""}`);
}

function withElectrical(outcome: ToolOutcome, electrical: BusMcAdvisory | undefined): ToolOutcome {
  if (electrical?.kind !== "advisory" || electrical.model !== "ideal_rc" || electrical.fixture !== "order_fixture") return outcome;
  const { rise_ns, pullup_ohm, max_load_ma_at_0_4_v, modes, draws, note, receipt } = electrical;
  // An absent or older/malformed sidecar must not hide a successful order or its key.
  if (typeof note !== "string" || draws <= 0 || ![rise_ns?.min, rise_ns?.max, pullup_ohm, max_load_ma_at_0_4_v,
    modes?.standard, modes?.fast, modes?.fast_plus, draws].every(Number.isFinite)) return outcome;
  const count = (n: number) => `${n.toLocaleString("en-US")} (${(100 * n / draws).toFixed(3)}%)`;
  const summary = `Electrical advisory (Order key fixture only): ${pullup_ohm} Ω pull-ups, modeled rise ${rise_ns.min.toFixed(1)}–${rise_ns.max.toFixed(1)} ns, maximum pull-up load ${max_load_ma_at_0_4_v.toFixed(3)} mA at 0.4 V.`;
  const thresholds = `Modeled rise-and-load counts (both lines, out of ${draws.toLocaleString("en-US")} draws): Standard ${count(modes.standard)}, Fast ${count(modes.fast)}, Fast-mode Plus ${count(modes.fast_plus)}.`;
  const source = typeof receipt?.path === "string" && typeof receipt.job_id === "string" ? `\nReceipt: ${receipt.path} (Slurm #${receipt.job_id}).` : "";
  return { ...outcome, text: `${outcome.text}\n\n${summary}\n${thresholds}\n${note}${source}`, data: { ...outcome.data, electrical } };
}

export async function firstAckOrder(cfg: Config, args: OrderArgs): Promise<ToolOutcome> {
  let netlist: string;
  let files: { path: string; content: string }[];
  try {
    netlist = args.netlist ?? (args.netlist_path ? readFileSync(args.netlist_path, "utf8") : "");
    files = args.firmware_files ?? (args.firmware_dir ? readFirmwareDir(args.firmware_dir) : []);
  } catch (error) {
    return { text: `Could not read the input: ${error instanceof Error ? error.message : String(error)}`, isError: true };
  }
  if (!netlist) return { text: "Give netlist_path or netlist.", isError: true };
  if (!files.length) return { text: "Give firmware_dir or firmware_files (.ino, .cpp, .h).", isError: true };
  const design = { netlist, firmware_files: files, parts: args.parts, ...(args.mcu_ref ? { mcu_ref: args.mcu_ref } : {}) };

  const post = async (path: string, body: Json): Promise<{ status: number; body: Json | null }> => {
    const timeout = AbortSignal.timeout(cfg.pollTimeoutMs ?? 280_000);
    const response = await (cfg.fetch ?? fetch)(`${cfg.baseUrl}${path}`, {
      method: "POST", redirect: "error",
      headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout,
    });
    return { status: response.status, body: (await response.json().catch(() => null)) as Json | null };
  };
  const message = (body: Json | null, status: number) => (body?.error as { message?: string } | undefined)?.message ?? `HTTP ${status}`;
  const payment = (body: Json, before: string[] = [], extra: Json = {}): ToolOutcome => {
    const credits_needed = body.credits_needed ?? body.required ?? body.price ?? 20;
    const { balance, checkout_url } = body;
    return {
      text: [...before, `Payment required, HTTP 402: the check costs ${String(credits_needed)} credits and the balance is ${String(balance)}. Nothing was debited. Ask the human to pay at ${String(checkout_url)}, wait with firstack_balance, then call firstack_order with run_check: true on the same files.`].join("\n"),
      isError: true,
      data: { ...extra, status: "payment_required", http_status: 402, credits_needed, required: credits_needed, balance, checkout_url, retry_after_payment: true },
    };
  };

  const order = async (key: string | undefined, before: string[] = [], extra: Json = {}): Promise<ToolOutcome> => {
    let answer: { status: number; body: Json | null };
    try {
      answer = await post("/api/v1/order", { ...design, ...(key ? { key } : {}) });
    } catch (error) {
      return { text: [...before, `The order request did not complete (${error instanceof Error ? error.message : String(error)}). Orders cost nothing: send it again.`].join("\n"), isError: true, data: extra };
    }
    const { status, body } = answer;
    const data = { ...extra, http_status: status, order: body?.order ?? "refused", design_hash: body?.design_hash ?? null, mock: MOCK_NOTE };
    if (status === 200) {
      return { text: [...before, `Order accepted (${MOCK_NOTE}). Design ${String(body?.design_hash).slice(0, 12)} holds a valid order key.`, PASS_MEANS].join("\n"), isError: false, data: { ...data, status: "mock_accepted" } };
    }
    // A stdio client may be newer than its server: old deployments used 402 for the missing key too.
    const todo = (body?.what_to_do ?? {}) as Json;
    if (status === 402 && body?.checkout_url) return payment(body, before, data);
    if (status === 402 && todo.checkout_url) return payment(todo, before, data);
    if (status === 428 || (status === 402 && (body?.error as { code?: string } | undefined)?.code === "order_key_required")) {
      return { text: [...before, `Order refused (${MOCK_NOTE}): this design has no order key. Call firstack_order with run_check: true on the same files (${String(todo.price ?? 20)} credits, kept only on a pass).`].join("\n"), isError: true, data: { ...data, status: "order_key_required", ...todo } };
    }
    if (status === 409) return { text: [...before, `Order refused, HTTP 409 (${MOCK_NOTE}): ${message(body, status)} The key was issued for another version of these files. Call firstack_order with run_check: true.`].join("\n"), isError: true, data: { ...data, status: "design_changed", changed: body?.changed ?? [] } };
    if (status === 410) return { text: [...before, `Order refused, HTTP 410 (${MOCK_NOTE}): ${message(body, status)}`].join("\n"), isError: true, data: { ...data, status: "key_revoked" } };
    return { text: [...before, `Order refused, HTTP ${status} (${MOCK_NOTE}): ${message(body, status)}`].join("\n"), isError: true, data: { ...data, status: "refused" } };
  };

  if (args.key || !args.run_check) return order(args.key);

  // Run the check; a pass carries the key.
  let answer: { status: number; body: Json | null };
  try {
    answer = await post("/api/v1/orderkey", design);
  } catch (error) {
    return { text: `The check request did not complete (${error instanceof Error ? error.message : String(error)}). It may have been charged: read firstack_balance before sending it again.`, isError: true };
  }
  const { status, body } = answer;
  if (status === 402 && body?.checkout_url) return payment(body);
  const check = body?.check as (CheckResult & { electrical?: BusMcAdvisory }) | undefined;
  if (status !== 200 || !check) return { text: `CIRCUIT ENGINE check failed: ${message(body, status)}`, isError: true, data: body ?? undefined };
  const ledger = body?.ledger as { credits?: number; reversed?: boolean; debit_tx?: string | null } | undefined;
  const money = !ledger?.debit_tx ? "Not charged." : ledger.reversed ? `Not charged: the debit of ${ledger.credits} credits was reversed (a check is paid only when it passes).` : `Charged ${ledger.credits} credits.`;
  const report = check.board && check.firmware ? renderText(check) : [check.summary, ...(check.cannot_judge ?? []).map((line) => `- ${line}`)].join("\n");
  const trace = busTrace(check);
  const checkData = { verdict: check.verdict, summary: check.summary, findings: check.findings, ledger: ledger ?? null, design_hash: body?.design_hash ?? null };
  const issued = body?.order_key as { key?: string } | null | undefined;
  if (check.verdict !== "contact" || !issued?.key) {
    const lines = [report, ...(trace.length ? ["", "Bus trace (simulated):", ...trace] : []), "", money, String(body?.order_key_note ?? "No key."), `Order not placed (${MOCK_NOTE}).`];
    return withElectrical({ text: lines.join("\n"), isError: true, data: { ...checkData, status: check.verdict === "contact" ? "no_key" : check.verdict, order: "refused" } }, check.electrical);
  }
  const outcome = await order(issued.key, [check.summary, money, `Order key: ${issued.key}`], { ...checkData, key: issued.key });
  return withElectrical(outcome, check.electrical);
}
