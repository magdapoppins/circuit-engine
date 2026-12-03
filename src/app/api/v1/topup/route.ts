import { apiError, customerFrom, observeApi, isEmail, readBody, unauthorized } from "@/lib/api";
import { DEFAULT_PACK, ensureCustomer, findCustomerByEmail, isPack, packFor, PACKS, topupCheckout } from "@/lib/ledger";

/** A checkout for a credit pack. Without x-api-key, `email` makes a new customer and its key is returned. */
export const POST = (request: Request) =>
  observeApi("POST /api/v1/topup", async () => {
    let customer = customerFrom(request);
    const body = await readBody(request);
    const pack =
      body.pack !== undefined ? String(body.pack) : typeof body.credits === "number" ? packFor(body.credits) : DEFAULT_PACK;
    if (!isPack(pack)) return apiError(400, "invalid_pack", `pack is one of: ${Object.keys(PACKS).join(", ")}`);
    const successUrl = typeof body.success_url === "string" && /^https?:\/\//.test(body.success_url) ? body.success_url : undefined;

    let apiKey: string | undefined;
    if (!customer) {
      if (request.headers.get("x-api-key")) return unauthorized();
      if (!isEmail(body.email)) return apiError(401, "unauthorized", "Send x-api-key, or an email to become a customer.");
      if (findCustomerByEmail(body.email)) return apiError(409, "customer_exists", "This email already has an API key.");
      customer = await ensureCustomer(body.email);
      apiKey = customer.api_key;
    }
    const checkout = await topupCheckout(customer.id, pack, successUrl);
    return Response.json({ ...checkout, pack, credits: PACKS[pack].credits, price_eur: PACKS[pack].price_cents / 100, api_key: apiKey });
  });
