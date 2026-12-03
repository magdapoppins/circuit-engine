import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { readItem } from "@/lib/driver/job";

export const dynamic = "force-dynamic";

export const GET = (request: Request, context: { params: Promise<{ id: string }> }) =>
  observeApi("GET /api/v1/items/{id}", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const item = readItem((await context.params).id, customer.id);
    return item ? Response.json({ item }) : apiError(404, "not_found", "No such item.");
  });
