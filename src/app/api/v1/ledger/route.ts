import { observeApi, customerFrom, unauthorized } from "@/lib/api";
import { entries } from "@/lib/ledger";

export const dynamic = "force-dynamic";

export const GET = (request: Request) =>
  observeApi("GET /api/v1/ledger", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    return Response.json({ entries: entries(customer.id) }, { headers: { "Cache-Control": "no-store" } });
  });
