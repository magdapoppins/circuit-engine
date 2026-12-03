import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { noteApiResearch } from "@/lib/api-events";
import { getResearch } from "@/lib/library/research";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}/research", async () => {
    const customer = customerFrom(request);
    if (!customer && request.headers.has("x-api-key")) return unauthorized();
    const { mpn } = await context.params;
    const research = getResearch(mpn, customer?.id);
    if (!research) return apiError(404, "not_found", "This part is not in the library.");
    noteApiResearch(research.verdict);
    return Response.json(research, { headers: { "cache-control": "private, no-store" } });
  });
