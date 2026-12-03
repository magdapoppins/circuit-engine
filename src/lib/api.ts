// Shared by the route handlers: error shape and customer auth (docs/api.md, Conventions).
import { noteApiCustomer, observeApiCall, type ApiEventRoute } from "./api-events";
import { findCustomerByApiKey, type Customer } from "./ledger";

export function apiError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

export const unauthorized = () => apiError(401, "unauthorized", "Send your customer key in the x-api-key header.");

export function customerFrom(request: Request): Customer | null {
  const key = request.headers.get("x-api-key")?.trim();
  const customer = key ? findCustomerByApiKey(key) : null;
  if (key && customer) noteApiCustomer(key, customer.id);
  return customer;
}

/** Preserve the normal handler/error behavior while observing authenticated calls. */
export const observeApi = (route: ApiEventRoute, run: () => Promise<Response>) => observeApiCall(route, () => handle(run));

/** The JSON object in the body, or {} when the body is empty or not an object. */
export async function readBody(request: Request): Promise<Record<string, unknown>> {
  const parsed: unknown = await request.json().catch(() => null);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
}

export const isEmail = (value: unknown): value is string =>
  typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim());

/** Run a handler; an unexpected error becomes a 500 in the API's error shape. */
export async function handle(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    console.error(error);
    return apiError(500, "internal", error instanceof Error ? error.message : "unexpected error");
  }
}
