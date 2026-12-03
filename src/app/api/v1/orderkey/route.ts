import { apiError, customerFrom, observeApi, readBody, unauthorized } from "@/lib/api";
import { noteApiBadge, noteApiCheck, trackApiItem } from "@/lib/api-events";
import { CHECK_CREDITS, designHash, freeFailCap, newCheckId, parseRequest, refuseBeforeRun, runCharged } from "@/lib/check/api";
import { DOES_NOT_PROVE, LIMITS, PROVES } from "@/lib/check/check";
import { inTurn } from "@/lib/kit/kit";
import { balance, charge, paymentRequired } from "@/lib/ledger";
import { fixtureElectrical } from "@/lib/orderkey/electrical";
import { fingerprint } from "@/lib/orderkey/hash";
import { issueKey, OrderKeyConfigError } from "@/lib/orderkey/keys";
import { PASS_MEANS } from "@/lib/orderkey/order";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

/**
 * POST {netlist, firmware_files, parts, mcu_ref?}: FirstAck check (same run and same money as POST /api/v1/check:
 * 20 credits kept only on contact, reversed on no_contact and cannot_judge, 429 after 10 free failures of a design, 402 with a checkout link on an empty balance), and on
 * verdict `contact` an order key bound to the design hash. no_contact and cannot_judge issue no key.
 */
export const POST = (request: Request) =>
  observeApi("POST /api/v1/orderkey", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const length = Number(request.headers.get("content-length") ?? 0);
    const cap = (LIMITS.netlist_bytes + LIMITS.firmware_total_bytes) * 1.5;
    if (length > cap) return apiError(413, "too_large", `The request is larger than ${Math.round(cap / 1e6)} MB.`);
    const parsed = parseRequest(await readBody(request));
    if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
    const input = parsed.input;

    const missing = refuseBeforeRun(input);
    if (missing) {
      noteApiCheck("cannot_judge");
      return Response.json({
        check: { verdict: "cannot_judge", summary: `Cannot judge: ${missing[0]}.`, findings: [], cannot_judge: missing, proves: PROVES, does_not_prove: DOES_NOT_PROVE },
        ledger: { credits: 0, debit_tx: null, reverse_tx: null, reversed: false, reason: "not charged: nothing was run" },
        order_key: null, order_key_note: "No key: the design could not be judged.",
      });
    }
    const fp = fingerprint(input);

    return inTurn(`check:${customer.id}`, async () => {
      const design = designHash(input);
      const capped = freeFailCap(customer.id, design, "Change the netlist or the firmware");
      if (capped) return apiError(429, "free_checks_used", capped);
      const id = newCheckId();
      trackApiItem(id, true);
      const charged = await charge(customer.id, id, CHECK_CREDITS, { kind: "check", input: { design, parts: input.parts, mcu: input.mcu ?? null, files: input.firmware.map((f) => f.path), design_hash: fp.design_hash }, status: "running" });
      if (!charged.ok) return paymentRequired(CHECK_CREDITS, await balance(customer.id), charged.checkout_url);
      const { result, error, ledger } = await runCharged(id, input, charged.txId);
      noteApiCheck(result?.verdict ?? "cannot_judge", id, result?.firmware?.transactions, result ?? undefined);
      if (!result) return Response.json({ error: { code: "check_failed", message: `The check failed to run and was not charged: ${error}` }, id, ledger }, { status: 500 });
      const snapshot = { netlist_hash: fp.netlist, firmware_hash: fp.firmware, mapping_hash: fp.mapping };
      let order_key: ReturnType<typeof issueKey> & { firmware_hash: string; fingerprint: typeof snapshot } | null = null;
      let order_key_note = result.verdict === "no_contact" ? "No key: the check found a fault. Fix it and run the check again." : "No key: the design could not be judged.";
      if (result.verdict === "contact") {
        try {
          order_key = { ...issueKey(customer.id, fp, input, id), firmware_hash: fp.firmware, fingerprint: snapshot };
          order_key_note = `Order key issued for design ${fp.design_hash.slice(0, 12)}: send it as \`key\` to POST /api/v1/order with the same files. Any change to the netlist, the firmware or the part mapping makes it refuse. ${PASS_MEANS}`;
        } catch (caught) {
          if (!(caught instanceof OrderKeyConfigError)) throw caught;
          order_key_note = `The check passed but no key was issued: ${caught.message}`;
        }
      }
      const electrical = fixtureElectrical(fp, input);
      if (order_key) noteApiBadge();
      return Response.json({ id, check: electrical ? { ...result, electrical } : result, ledger, design_hash: fp.design_hash, order_key, order_key_note });
    });
  });
