import { apiError, customerFrom, observeApi, readBody, unauthorized } from "@/lib/api";
import { noteApiCheck, trackApiItem } from "@/lib/api-events";
import { CHECK_CREDITS, designHash, FREE_FAILS_PER_DAY, freeFailCap, newCheckId, parseRequest, refuseBeforeRun, runCharged } from "@/lib/check/api";
import { DOES_NOT_PROVE, LIMITS, PROVES } from "@/lib/check/check";
import { storedParts } from "@/lib/check/facts";
import { SUPPORTED_MODULES } from "@/lib/check/mcu";
import { inTurn } from "@/lib/kit/kit";
import { balance, charge, paymentRequired } from "@/lib/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const supported = () => ({ mcu_modules: SUPPORTED_MODULES, parts: storedParts() });

/**
 * POST {netlist, firmware_files: [{path, content}], parts: {"U3": "TMP117"}, mcu_ref?}: the customer's own KiCad
 * netlist and own firmware, run together. Answers when the run is over (a few seconds).
 * Money: you pay only when it passes. 20 credits (CHECK_CREDITS) are debited when the run starts and KEPT only on
 * the verdict contact. no_contact and cannot_judge are reversed with the reason; what can be refused before running
 * is never debited. The same design may fail free 10 times per customer per day, then 429. Not enough credits: 402
 * with a checkout link.
 */
export const POST = (request: Request) =>
  observeApi("POST /api/v1/check", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const length = Number(request.headers.get("content-length") ?? 0);
    const cap = LIMITS.netlist_bytes + LIMITS.firmware_total_bytes;
    if (length > cap * 1.5) return apiError(413, "too_large", `The request is larger than ${Math.round((cap * 1.5) / 1e6)} MB.`);
    const parsed = parseRequest(await readBody(request));
    if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);

    const missing = refuseBeforeRun(parsed.input);
    if (missing) {
      noteApiCheck("cannot_judge");
      return Response.json({
        check: { verdict: "cannot_judge", summary: `Cannot judge: ${missing[0]}.`, findings: [], cannot_judge: missing, proves: PROVES, does_not_prove: DOES_NOT_PROVE, supported: supported() },
        ledger: { credits: 0, debit_tx: null, reverse_tx: null, reversed: false, reason: "not charged: nothing was run" },
      });
    }

    // One customer's checks run one at a time: two at once cannot both spend the last credits' worth of compute.
    return inTurn(`check:${customer.id}`, async () => {
      const design = designHash(parsed.input);
      const capped = freeFailCap(customer.id, design, "Change the netlist or the firmware");
      if (capped) return apiError(429, "free_checks_used", capped);
      const id = newCheckId();
      trackApiItem(id, true);
      const charged = await charge(customer.id, id, CHECK_CREDITS, { kind: "check", input: { design, parts: parsed.input.parts, mcu: parsed.input.mcu ?? null, files: parsed.input.firmware.map((f) => f.path) }, status: "running" });
      if (!charged.ok) return paymentRequired(CHECK_CREDITS, await balance(customer.id), charged.checkout_url);
      const { result, error, ledger } = await runCharged(id, parsed.input, charged.txId);
      noteApiCheck(result?.verdict ?? "cannot_judge", id, result?.firmware?.transactions, result ?? undefined);
      if (!result) return Response.json({ error: { code: "check_failed", message: `The check failed to run and was not charged: ${error}` }, id, ledger }, { status: 500 });
      return Response.json({ id, check: result, ledger });
    });
  });

/** GET: what the check supports and costs. Runs nothing. */
export const GET = (request: Request) =>
  observeApi("GET /api/v1/check", async () => {
    if (!customerFrom(request)) return unauthorized();
    return Response.json({ price: CHECK_CREDITS, charged_on: "contact", free_failing_checks_per_design_per_day: FREE_FAILS_PER_DAY, supported: supported(), limits: LIMITS, proves: PROVES, does_not_prove: DOES_NOT_PROVE });
  });
