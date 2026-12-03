import { customerFrom, observeApi, unauthorized } from "@/lib/api";
import { categoriesOf, filterParts, isPartStatus } from "@/lib/library/filter";
import { listParts } from "@/lib/library/read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET: the library's catalogue, one row per part FirstAck knows (status, what it measures, address, price to
 * run). Filters: ?q= (part number or function), ?status= (proven | not proven | cannot judge | not run),
 * ?category=. Reads only; costs nothing. The facts of a part are in GET /api/v1/parts/:mpn.
 */
export const GET = (request: Request) =>
  observeApi("GET /api/v1/parts", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const query = new URL(request.url).searchParams;
    const all = listParts({ customerId: customer.id });
    const status = query.get("status");
    const parts = filterParts(all, { q: query.get("q") ?? "", status: isPartStatus(status) ? status : "", category: query.get("category") ?? "" });
    return Response.json({ parts, count: parts.length, total: all.length, categories: categoriesOf(all) }, { headers: { "cache-control": "private, no-store" } });
  });
