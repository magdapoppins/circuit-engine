import { noteApiBalance } from "@/lib/api-events";
import { observeApi, customerFrom, unauthorized } from "@/lib/api";
import { balance } from "@/lib/ledger";

export const dynamic = "force-dynamic";

export const GET = (request: Request) =>
  observeApi("GET /api/v1/balance", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const credits = await balance(customer.id);
    noteApiBalance(credits);
    return Response.json(
      { balance: credits, unit: "credits" },
      { headers: { "Cache-Control": "no-store" } },
    );
  });
