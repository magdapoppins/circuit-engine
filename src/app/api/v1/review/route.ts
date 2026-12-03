import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { noteApiCheck, trackApiItem } from "@/lib/api-events";
import { CHECK_CREDITS, freeFailCap, newCheckId } from "@/lib/check/api";
import { getDb } from "@/lib/db";
import { MAX_ATO_LENGTH, parseAtoModule, type Unsupported } from "@/lib/kit/ato-review-parse";
import { loadReviewKit, prepareReview, REVIEW_PASS_MEANS, reviewDesignHash, runReview } from "@/lib/kit/ato-review";
import { inTurn, normaliseMpn } from "@/lib/kit/kit";
import { balance, charge, KIT_RUN_CREDITS, paymentRequired, refund } from "@/lib/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 150;

const MAX_BODY_BYTES = MAX_ATO_LENGTH * 6 + 1024;
async function readReviewBody(request: Request): Promise<Record<string, unknown> | "too_large"> {
  if (Number(request.headers.get("content-length")) > MAX_BODY_BYTES) return "too_large";
  if (!request.body) return {};
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let length = 0;
  let raw = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        return "too_large";
      }
      raw += decoder.decode(value, { stream: true });
    }
    const parsed: unknown = JSON.parse(raw + decoder.decode());
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  } finally {
    reader.releaseLock();
  }
}

const refused = (unsupported: Unsupported[]) => Response.json({
  error: { code: "unsupported_construct", message: "Unsupported construct: review supports only the module subset emitted by CIRCUIT ENGINE." },
  unsupported,
}, { status: 422 });

export const POST = (request: Request) => observeApi("POST /api/v1/review", async () => {
  const customer = customerFrom(request);
  if (!customer) return unauthorized();
  const body = await readReviewBody(request);
  if (body === "too_large" || (typeof body.ato === "string" && body.ato.length > MAX_ATO_LENGTH)) return apiError(413, "too_large", `ato must be at most ${MAX_ATO_LENGTH} characters.`);
  const mpn = typeof body.mpn === "string" && body.mpn.length <= 60 ? normaliseMpn(body.mpn) : "";
  if (!/^[A-Z0-9][A-Z0-9._+/\-]*$/.test(mpn) || typeof body.ato !== "string" || !body.ato.trim()) return apiError(400, "invalid_request", "Give the exact part number as mpn and the CIRCUIT ENGINE module source as ato.");
  const parsed = parseAtoModule(body.ato);
  if (!parsed.ok) return refused(parsed.unsupported);
  const kit = await loadReviewKit(mpn);
  if (!kit) return Response.json({
    error: "stored_kit_required", review: "refused",
    next: `A proven stored kit for ${mpn} is required before review. No credits were debited.`,
    what_to_do: { run: "POST /api/v1/kit", mpn, price: KIT_RUN_CREDITS },
    pass_means: REVIEW_PASS_MEANS,
  }, { status: 428 });
  if (kit.module.module !== parsed.wiring.module) return refused([{ line: null, construct: "module does not have the emitted name for this part" }]);
  if (JSON.stringify(kit.module.supply) !== JSON.stringify(parsed.wiring.supply)) return refused([{ line: null, construct: "changes to the emitted supply assertion are not supported" }]);
  const design = reviewDesignHash(mpn, parsed.wiring);
  const prepared = prepareReview(kit, parsed.wiring);
  return inTurn(`check:${customer.id}`, async () => {
    if (request.signal.aborted) return apiError(408, "request_cancelled", "Review was cancelled before it started. No credits were debited.");
    const capped = freeFailCap(customer.id, design, "Change the wiring");
    if (capped) return apiError(429, "free_checks_used", capped);
    const id = newCheckId();
    trackApiItem(id, true);
    const charged = await charge(customer.id, id, CHECK_CREDITS, { kind: "check", input: { mode: "review", mpn, design }, status: "running" });
    if (!charged.ok) return paymentRequired(CHECK_CREDITS, await balance(customer.id), charged.checkout_url);
    let review: Awaited<ReturnType<typeof runReview>> | null = null;
    try {
      review = await runReview(kit, prepared);
    } catch (error) {
      console.error(`review ${id}: native run failed`, error);
    }
    noteApiCheck(review?.verdict ?? "cannot_judge", id, review?.run.transactions);
    const passed = review?.verdict === "contact";
    const reason = passed ? null : (review?.summary ?? "The stored driver review could not run.").slice(0, 300);
    const reversed = passed ? null : await refund(id, reason ?? undefined);
    const judged = review !== null && review.verdict !== "cannot_judge";
    getDb().prepare("UPDATE items SET status = ?, verdict_json = ? WHERE id = ?")
      .run(judged ? "done" : "failed", JSON.stringify({ status: passed ? "ok" : judged ? "failed" : "unknown", reasons: [review?.summary ?? reason], charged: passed || !reversed?.ok }), id);
    const ledger = { credits: CHECK_CREDITS, debit_tx: charged.txId, reverse_tx: reversed?.ok ? reversed.txId : null, reversed: reversed?.ok ?? false, reason };
    if (!review || (!passed && !ledger.reversed)) return Response.json({
      error: { code: "check_failed", message: ledger.reversed ? "The review could not run and its debit was reversed." : "The review failed; the debit reversal could not be confirmed." },
      id, ledger,
    }, { status: 500 });
    return Response.json({ id, review, ledger });
  });
});
