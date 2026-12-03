import { customerFrom, handle, unauthorized } from "@/lib/api";
import { PORTAL_SIGN_IN } from "@/lib/creem";

export const POST = (request: Request) => handle(async () => {
  const customer = customerFrom(request);
  if (!customer || customer.api_key === process.env.KIT_DEMO_API_KEY) return unauthorized();
  // CREEM exposes /customers/billing, but its links are already signed in. App signup does not
  // verify email, so only link to CREEM's own authenticated portal entry point.
  return Response.json({ customer_portal_link: PORTAL_SIGN_IN }, { headers: { "Cache-Control": "no-store" } });
});
