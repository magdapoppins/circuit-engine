// CIRCUIT ENGINE MCP client (tool names keep the firstack_ prefix). The live path only calls the kit and read-only billing APIs.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const MUTATIONS = ["no-pullups", "flip-strap", "swap-bus", "driver-address", "rail-5v", "cap-value", "pullup-10k", "pin-numbers", "spare-pin-grounded"] as const;
export interface KitArgs {
  mpn: string;
  mutate?: (typeof MUTATIONS)[number];
  /** Sent as Idempotency-Key: the same request_id is the same run and the same debit. Generated when omitted. */
  request_id?: string;
}
export interface DriverArgs extends KitArgs {
  manufacturer?: string;
  datasheet_url?: string;
  target?: string;
  wait_seconds?: number;
}
export interface BalanceArgs {
  wait_seconds?: number;
  minimum_balance?: number;
}
export interface Config {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof fetch;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
}
export interface ToolOutcome {
  text: string;
  isError: boolean;
  data?: Record<string, unknown>;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const baseUrl = env.PARTS_DESK_URL;
  const apiKey = env.PARTS_DESK_API_KEY;
  if (!baseUrl) throw new Error("PARTS_DESK_URL is not set (e.g. http://localhost:3000)");
  if (!apiKey) throw new Error("PARTS_DESK_API_KEY is not set (use a customer API key)");
  return { baseUrl: baseUrl.replace(/\/+$/, ""), apiKey };
}

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const number = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? v : null;
const string = (v: unknown) => typeof v === "string" ? v : null;
const objects = (v: unknown) => Array.isArray(v) ? v.flatMap((x) => { const r = record(x); return r ? [r] : []; }) : [];
const pick = (v: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.filter((key) => Object.hasOwn(v, key)).map((key) => [key, v[key]]));
const fail = (text: string, data?: Record<string, unknown>): ToolOutcome => ({ text, isError: true, data });

async function call(cfg: Config, path: string, body?: unknown, timeoutMs = 30_000, extraHeaders: Record<string, string> = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const response = await (cfg.fetch ?? fetch)(cfg.baseUrl + path, {
    method: body === undefined ? "GET" : "POST",
    // Following a 307/308 can replay the POST. Never follow redirects with the customer key.
    redirect: "error",
    headers: { "x-api-key": cfg.apiKey, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extraHeaders },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: cfg.signal ? AbortSignal.any([cfg.signal, timeout]) : timeout,
  });
  const raw = await response.text();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { /* No JSON error details. */ }
  return { status: response.status, body: record(parsed) };
}

type ResponseBody = Awaited<ReturnType<typeof call>>;
function apiError(r: ResponseBody) {
  const e = record(r.body?.error);
  return `CIRCUIT ENGINE API HTTP ${r.status}${typeof e?.code === "string" ? ` (${e.code})` : ""}.`;
}

function paymentRequired(r: ResponseBody, retryArgs: KitArgs) {
  const required = number(r.body?.required) ?? number(r.body?.price);
  const balance = number(r.body?.balance);
  const checkout_url = string(r.body?.checkout_url) ?? string(record(r.body?.topup)?.checkout_url);
  return fail([
    "PAYMENT REQUIRED (HTTP 402). Nothing was debited.",
    `Credits needed: ${required ?? "unknown"}; balance: ${balance ?? "unknown"}.`,
    `Checkout: ${checkout_url ?? "(no URL returned)"}`,
    "Show the checkout link to the human and ask them to pay. Do not pay on their behalf.",
    `Once funded (check firstack_balance with minimum_balance${required === null ? "" : `: ${required}`}), call this same tool again with exactly these arguments: ${JSON.stringify(retryArgs)}.`,
  ].join("\n"), { status: "payment_required", http_status: 402, required, balance, checkout_url, debited: false, retry_args: retryArgs });
}

async function ledger(cfg: Config) {
  try {
    const r = await call(cfg, "/api/v1/ledger", undefined, 5_000);
    if (r.status !== 200 || !Array.isArray(r.body?.entries)) return null;
    return objects(r.body.entries).map((e) => pick(e, ["id", "item_id", "kind", "amount", "reason", "cause", "reversal_of", "creem_tx_id", "created_at", "amount_eur"]));
  } catch {
    return null;
  }
}

function billingFor(kitLedger: unknown) {
  const l = record(kitLedger);
  const credits = number(l?.credits);
  const debit_tx = string(l?.debit_tx);
  const reverse_tx = string(l?.reverse_tx);
  const reversed = typeof l?.reversed === "boolean" ? l.reversed : null;
  return {
    credits, debit_tx, reverse_tx, reversed,
    detail: reversed ? `Debit reversed (${credits ?? "unknown"} credits returned).`
      : debit_tx ? `Ledger shows a debit of ${credits ?? "unknown"} credits and no reversal.`
      : "Billing unconfirmed: the kit API reported no transaction.",
  };
}

// Only kit evidence, never the upstream response, provider logs, search output, or verbatim examples.
function sourcedFacts(value: unknown) {
  const f = record(value);
  const driver = record(f?.driver);
  const circuit = record(f?.circuit);
  return {
    driver: driver ? {
      ...pick(driver, ["mpn", "manufacturer", "source_url", "datasheet_url", "datasheet_revision", "fetched_at", "bus", "i2c_addresses", "protocol", "register_width_bits", "lsb_first", "supply", "commands", "timings", "start_writes", "crc", "crc_known", "measurements", "facts"]),
      registers: objects(driver.registers).map((reg) => ({
        ...pick(reg, ["name", "address", "width_bits", "access", "reset_value"]),
        bit_fields: objects(reg.bit_fields).map((bit) => pick(bit, ["name", "msb", "lsb"])),
      })),
      worked_examples: objects(driver.worked_examples).map((e) => pick(e, ["measurement_id", "raw", "raw_hex", "expected_value", "unit"])),
      disputed_keys: objects(driver.disputed).map((e) => e.key),
    } : null,
    circuit: circuit ? {
      ...pick(circuit, ["mpn", "source_url", "fetched_at", "package", "pins", "supply", "pullups_required", "pullup_ohm", "address_pins", "address_table", "decoupling", "agreed"]),
      disputed_keys: objects(circuit.disputed).map((e) => e.key),
    } : null,
  };
}

async function runKit(cfg: Config, args: KitArgs, body: KitArgs & { datasheet_url?: string }): Promise<ToolOutcome> {
  // The kit API treats one Idempotency-Key as one run and one debit, so an explicit resubmission with the same
  // request_id cannot start a second run or charge twice.
  const requestId = args.request_id ?? `mcp-${randomUUID()}`;
  let response: ResponseBody;
  try {
    response = await call(cfg, "/api/v1/kit", body, undefined, { "idempotency-key": requestId });
  } catch {
    return fail(
      `Kit submission not confirmed. The server may have accepted it; do not resubmit automatically. ` +
        `If the human wants to retry, call this tool again with the same arguments plus request_id: ${JSON.stringify(requestId)}: ` +
        `the same request_id is the same run and the same debit.`,
      { status: "unconfirmed", request_id: requestId, debited: null },
    );
  }
  if (response.status === 402) return paymentRequired(response, args);
  if (response.status !== 202) return fail(`${apiError(response)} No automatic resubmission.`);

  const accepted = record(response.body?.job);
  const id = string(accepted?.id);
  if (!id || !/^kit_[a-f0-9]{16}$/.test(id)) return fail("Kit accepted but no valid job ID returned. Do not resubmit.");
  // The documented poll is same-origin and derived from the accepted job ID.
  const poll = `/api/v1/kit/${id}`;
  const pending = (detail: string) => fail(`${detail} Kit ${id}: check GET ${poll}; do not submit another kit for this run.`, { status: "pending", job_id: id, poll });
  const deadline = Date.now() + (cfg.pollTimeoutMs ?? 180_000);
  let job = accepted;
  let kitLedger: unknown;
  while (Date.now() < deadline) {
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const r = await call(cfg, poll, undefined, Math.min(30_000, remaining));
      if (r.status !== 200) return pending(apiError(r));
      job = record(r.body?.job);
      if (job?.id !== id) return pending("Invalid kit job response.");
      if (job.status === "done" || job.status === "error") {
        kitLedger = r.body?.ledger;
        break;
      }
      if (job.status !== "running") return pending("Unrecognized kit job state.");
      await sleep(Math.min(cfg.pollIntervalMs ?? 1_500, Math.max(0, deadline - Date.now())), undefined, { signal: cfg.signal });
    } catch {
      return pending("Kit poll interrupted or unavailable.");
    }
  }

  if (job?.status !== "done" && job?.status !== "error") return pending("Kit still running at the poll deadline.");
  const result = record(job.result);
  if (job.status === "done" && (typeof job.proven !== "boolean" || !result)) return pending("Completed job did not include a verdict and result.");
  const evidence = record(result?.evidence);
  const verdict = string(job.verdict) ?? string(evidence?.verdict) ?? "not proven: the kit job ended in error";
  const reason = string(objects(evidence?.failed)[0]?.reason) ?? verdict;
  const billing = billingFor(kitLedger);
  const proven = job.status === "done" && job.proven === true;
  const atoCheck = record(result?.ato_check);
  const atoLine = atoCheck
    ? `\natopile acceptance (advisory): ${atoCheck.ok === true ? "pass" : atoCheck.ok === false ? "fail" : "skipped"}${typeof atoCheck.version === "string" ? ` (${atoCheck.version})` : ""}${typeof atoCheck.reason === "string" ? ` — ${atoCheck.reason}` : ""}.`
    : "";
  const data = {
    status: job.status,
    job_id: id,
    mpn: string(job.mpn) ?? args.mpn,
    mutate: job.mutate ?? null,
    mutation_applied: evidence?.mutation_applied ?? null,
    proven, verdict, reason,
    simulation: string(evidence?.simulated),
    files: objects(record(result?.driver)?.files).filter((f) => typeof f.path === "string" && typeof f.content === "string").map((f) => pick(f, ["path", "content"])),
    circuit: record(result?.circuit) ?? null,
    ato: string(result?.ato),
    ...(atoCheck ? { ato_check: pick(atoCheck, ["ran", "ok", "version", "seconds", "log_tail", "reason"]) } : {}),
    svg: string(result?.svg),
    facts: sourcedFacts(result?.facts),
    gate: Object.fromEntries(["compile", "checks", "firstContact", "examples"].flatMap((key) => {
      const gate = record(record(result?.gate)?.[key]);
      return gate ? [[key, pick(gate, ["pass", "reason", "transactions", "passed", "total"])]] : [];
    })),
    billing,
  };
  return { text: `${data.mpn}: ${proven ? "PROVEN IN SIMULATION" : "NOT PROVEN"} — ${verdict}${atoLine}\n${billing.detail}`, isError: job.status === "error", data };
}

export function firstAckKit(cfg: Config, args: KitArgs) {
  return runKit(cfg, args, { mpn: args.mpn, mutate: args.mutate });
}

export function partsDeskDriver(cfg: Config, args: DriverArgs) {
  if (args.target !== undefined && args.target !== "esp32") return Promise.resolve(fail("CIRCUIT ENGINE only supports the esp32 target."));
  // The kit API has no manufacturer override, and a datasheet override is the operator's (403 for customers):
  // both legacy fields are accepted and not sent. Legacy wait_seconds must never cause a POST retry.
  return runKit(cfg, args, { mpn: args.mpn, mutate: args.mutate });
}

export async function firstAckBalance(cfg: Config, args: BalanceArgs = {}): Promise<ToolOutcome> {
  const wait = args.wait_seconds ?? 0;
  const minimum = args.minimum_balance ?? (wait > 0 ? 1 : null);
  const deadline = Date.now() + wait * 1_000;
  let balance: number | null = null;
  try {
    do {
      const timeLeft = deadline - Date.now();
      if (balance !== null && timeLeft <= 0) break;
      const r = await call(cfg, "/api/v1/balance", undefined, wait ? Math.min(30_000, Math.max(1, timeLeft)) : 5_000);
      if (r.status !== 200) return fail(apiError(r));
      balance = number(r.body?.balance);
      if (balance === null) return fail("CIRCUIT ENGINE returned no numeric balance.");
      if (minimum === null || balance >= minimum || Date.now() >= deadline) break;
      await sleep(Math.min(cfg.pollIntervalMs ?? 1_500, Math.max(0, deadline - Date.now())), undefined, { signal: cfg.signal });
    } while (Date.now() < deadline);
  } catch {
    if (balance === null || Date.now() < deadline || cfg.signal?.aborted) return fail("Balance check interrupted or unavailable.");
  }
  const minimum_met = minimum === null || (balance !== null && balance >= minimum);
  const entries = (await ledger(cfg))?.slice(0, 8) ?? null;
  const lines = [`Balance: ${balance} credits`];
  if (minimum !== null) lines.push(`Minimum ${minimum}: ${minimum_met ? "met" : "not met"}.`);
  if (entries === null) lines.push("Ledger unavailable.");
  else for (const e of entries) lines.push(`${e.kind} ${e.amount} credits${e.reversal_of ? ` (reverses ${e.reversal_of})` : ""}${e.cause ? `: ${e.cause}` : ""}`);
  return { text: lines.join("\n"), isError: false, data: { balance, unit: "credits", minimum_balance: minimum, minimum_met, entries } };
}
