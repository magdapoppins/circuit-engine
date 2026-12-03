import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { alternativesFor, BASIS } from "@/lib/library/interchange";
import { getPart, listParts } from "@/lib/library/read";
import type { Part } from "@/lib/library/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET: the library parts that could replace this one, best fit first (drop-in, footprint, functional), each with
 * the fact checks behind its level. A comparison of stored datasheet facts, not a run. It returns levels and check
 * results only, never facts, prices or stock: those stay inside a kit (VISION, Data). Costs no credits.
 */
export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}/alternatives", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { mpn } = await context.params;
    const viewer = { customerId: customer.id };
    const part = getPart(mpn, viewer);
    if (!part) return apiError(404, "not_found", "This part is not in the library. POST /api/v1/kit {mpn} starts a kit run for it.");
    const parts = listParts(viewer).flatMap((summary) => {
      const loaded = getPart(summary.mpn, viewer);
      return loaded ? [loaded] : ([] as Part[]);
    });
    const alternatives = await alternativesFor(part, { parts });
    return Response.json({ mpn: part.mpn, basis: BASIS, alternatives }, { headers: { "cache-control": "private, no-store" } });
  });
