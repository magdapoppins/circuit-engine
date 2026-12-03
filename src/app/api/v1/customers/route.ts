import { apiError, handle, isEmail, readBody } from "@/lib/api";
import { ensureCustomer, findCustomerByEmail } from "@/lib/ledger";

/** Demo sign-up: an email becomes a customer with an API key and an empty credit account. */
export const POST = (request: Request) =>
  handle(async () => {
    const { email } = await readBody(request);
    if (!isEmail(email)) return apiError(400, "invalid_email", "Send {\"email\": \"you@example.com\"}.");
    // The key is shown once: knowing an email must not be enough to get someone's key.
    if (findCustomerByEmail(email)) return apiError(409, "customer_exists", "This email already has an API key.");
    const customer = await ensureCustomer(email);
    return Response.json({ customer_id: customer.id, email: customer.email, api_key: customer.api_key, balance: 0 }, { status: 201 });
  });
