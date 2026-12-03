import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { getPart } from "@/lib/library/read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET: one part as FirstAck knows it (the same read model as the page /library/:mpn): facts with their source and
 * how they were agreed, driver file names, circuit drawing, last gate verdict with its evidence, mutation score,
 * the caller's runs with their ledger rows, and correction proposals. Reads only; costs nothing. Driver file
 * contents are in /download and come with a kept debit for the part.
 */
export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { mpn } = await context.params;
    const part = getPart(mpn, { customerId: customer.id });
    if (!part) return apiError(404, "not_found", "This part is not in the library. POST /api/v1/kit {mpn} starts a kit run for it.");
    return Response.json({ part }, { headers: { "cache-control": "private, no-store" } });
  });
