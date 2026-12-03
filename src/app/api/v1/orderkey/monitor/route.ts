import { timingSafeEqual } from "node:crypto";
import { apiError, handle } from "@/lib/api";
import { acceptMonitorWebhook } from "@/lib/history/monitors";
import { handleMonitorEvents, recheckPart } from "@/lib/orderkey/expiry";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_BODY_BYTES = 1024 * 1024;

function isOperator(request: Request): boolean {
  const expected = process.env.KIT_ADMIN_KEY?.trim();
  const given = request.headers.get("x-admin-key")?.trim();
  return !!expected && !!given && expected.length === given.length && timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}

/**
 * Two callers:
 * - Keenable: a signed Monitor webhook (same verification as /api/keenable/monitor, through acceptMonitorWebhook).
 *   The event is recorded, then the stored checks of the designs using that part are run again.
 * - The operator (x-admin-key), for a demonstration: {"mpn": "TMP117", "staged": true, "kit_root"?: "..."} runs the
 *   same re-check without any webhook. It is always labelled "staged revision", in the answer and in the reason a
 *   revoked key carries.
 */
export const POST = (request: Request) =>
  handle(async () => {
    const raw = Buffer.from(await request.arrayBuffer());
    if (raw.byteLength > MAX_BODY_BYTES) return new Response(null, { status: 413 });

    if (request.headers.get("x-admin-key")) {
      if (!isOperator(request)) return apiError(401, "unauthorized", "Not the operator.");
      let body: { mpn?: unknown; kit_root?: unknown };
      try {
        body = JSON.parse(raw.toString("utf8")) as typeof body;
      } catch {
        return apiError(400, "invalid_request", "JSON expected.");
      }
      if (typeof body.mpn !== "string" || !body.mpn.trim() || body.mpn.length > 60) return apiError(400, "invalid_request", "mpn is required.");
      const reruns = await recheckPart(body.mpn.trim(), { staged: true, kitRoot: typeof body.kit_root === "string" ? body.kit_root : undefined });
      return Response.json({ label: "staged revision", part: body.mpn.trim(), reruns });
    }

    let status: number;
    try {
      status = acceptMonitorWebhook(request.headers, raw).status;
    } catch {
      // Never echo or log the provider payload, signature or key on errors.
      return new Response(null, { status: 500 });
    }
    if (status !== 200) return new Response(null, { status });
    const handled = await handleMonitorEvents();
    return Response.json({ handled: handled.map((event) => ({ part: event.part, run_id: event.run_id, reruns: event.reruns })) });
  });
