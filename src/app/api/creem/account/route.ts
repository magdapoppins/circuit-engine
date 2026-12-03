import { customerFrom, handle, unauthorized } from "@/lib/api";
import { subscriptions } from "@/lib/creem-subscriptions";
import { balance, entries } from "@/lib/ledger";

export const GET = (request: Request) => handle(async () => {
  const customer = customerFrom(request);
  if (!customer) return unauthorized();
  return Response.json({ balance: await balance(customer.id), entries: entries(customer.id), subscriptions: subscriptions(customer.id) }, {
    headers: { "Cache-Control": "no-store" },
  });
});
