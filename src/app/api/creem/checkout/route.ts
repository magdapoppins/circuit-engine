import { apiError, customerFrom, handle, readBody, unauthorized } from "@/lib/api";
import { isPlan } from "@/lib/creem-plans";
import { planCheckout, subscriptions } from "@/lib/creem-subscriptions";

export const POST = (request: Request) => handle(async () => {
  const customer = customerFrom(request);
  if (!customer || customer.api_key === process.env.KIT_DEMO_API_KEY) return unauthorized();
  const { plan } = await readBody(request);
  if (!isPlan(plan)) return apiError(400, "invalid_plan", "Choose maker or pro.");
  if (subscriptions(customer.id).some(({ status }) => status === "active" || status === "scheduled_cancel")) {
    return apiError(409, "subscription_exists", "Manage your current plan in the CREEM portal.");
  }
  return Response.json(await planCheckout(customer, plan), { headers: { "Cache-Control": "no-store" } });
});
