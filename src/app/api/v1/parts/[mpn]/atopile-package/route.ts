import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { hasKeptDebit, RELEASE_NOTE } from "@/lib/kit/billing";
import { getAtopilePackage } from "@/lib/library/atopile-package";
import { loadPart } from "@/lib/library/read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}/atopile-package", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { mpn } = await context.params;
    const part = loadPart(mpn);
    if (!part) return apiError(404, "not_found", "This part is not in the library.");
    if (!hasKeptDebit(customer.id, part.mpn)) return apiError(403, "files_not_released", RELEASE_NOTE);
    const result = await getAtopilePackage(mpn);
    if (!result) return apiError(404, "no_files", "No proven, supported atopile package is stored for this part.");
    return Response.json(result, { headers: { "cache-control": "private, no-store" } });
  });
