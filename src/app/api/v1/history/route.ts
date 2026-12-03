import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { withoutProviderCost } from "@/lib/kit/billing";
import { hasStoredKit } from "@/lib/kit/kit";
import { getHistory, HistoryInputError, MakerPageNotFound, normalizedMpn } from "@/lib/history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request) => observeApi("GET /api/v1/history", async () => {
  try {
    if (!customerFrom(request)) return unauthorized();
    const mpn = normalizedMpn(new URL(request.url).searchParams.get("mpn") ?? "");
    // History is evidence of a kit, not a lookup on its own: it is answered only for a part that has a stored kit.
    const outRoot = process.env.KIT_OUT_ROOT ? `${process.env.KIT_OUT_ROOT}/kit` : undefined;
    if (!hasStoredKit(mpn, outRoot)) return apiError(404, "no_kit", "No kit is stored for this part. POST /api/v1/kit generates one; its history is then available here.");
    const result = await getHistory(mpn);
    // Customer kits receive our derived readings and maker link, not any archived page text.
    return Response.json(withoutProviderCost({ ...result, captures: result.captures.map((entry) => ({ ...entry, evidence: null })) }), {
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    if (error instanceof HistoryInputError) return apiError(400, "invalid_mpn", error.message);
    if (error instanceof MakerPageNotFound) return apiError(404, "maker_page_not_found", error.message);
    return apiError(502, "history_unavailable", "Part history is temporarily unavailable.");
  }
});
