import { createHmac, timingSafeEqual } from "node:crypto";
import { ApiError, requestJson, requireEnv, type RequestOptions } from "./http";

const TEST_BASE = "https://test-api.creem.io/v1";
export const PORTAL_SIGN_IN = "https://creem.io/portal/login";

export interface Product {
  id: string;
  name: string;
  price: number;
  currency: string;
  billing_type: "onetime" | "recurring";
  product_url?: string;
}

export interface CreateProductInput {
  name: string;
  description: string;
  /** Cents; 0 or at least 100. */
  price: number;
  currency: "EUR" | "USD";
  billing_type: "onetime" | "recurring";
  billing_period?: string;
  default_success_url?: string;
  /** Makes the call an upsert: the same external_id updates the product instead of adding one. */
  external_id?: string;
  features?: {
    type: "customerCredits";
    description: string;
    /** amount is an integer string; bucket_name is the credit account the purchase funds. */
    customer_credits: { amount: string; unit_label: string; bucket_name: string };
  }[];
}

export interface CreateCheckoutInput {
  product_id: string;
  request_id?: string;
  success_url?: string;
  units?: number;
  customer?: { id?: string; email?: string };
  metadata?: Record<string, unknown>;
}

export interface Checkout {
  id: string;
  status: "pending" | "processing" | "completed" | "expired";
  checkout_url?: string;
  request_id?: string;
  metadata?: Record<string, unknown>;
}

export interface Customer {
  id: string;
  email: string;
  name?: string;
}

export interface CreditAccount {
  id: string;
  customer_id: string;
  name: string;
  unit_label: string;
  status: "active" | "frozen" | "closed";
}

export interface CreditEntry {
  id: string;
  transaction_id: string;
  account_id: string;
  side: "debit" | "credit";
  /** Integer as a string. */
  amount: string;
  created_at: string;
}

export interface CreditTransaction {
  id: string;
  reference: string;
  idempotency_key: string;
  reversal_of?: string | null;
  entries: CreditEntry[];
  created_at: string;
}

export interface Movement {
  /** Whole credits. */
  amount: number;
  reference: string;
  idempotency_key: string;
}

type CallOptions = Pick<RequestOptions, "method" | "body" | "retries" | "retryServerErrors" | "timeoutMs">;

const apiBase = () => (process.env.CREEM_API_BASE || TEST_BASE).replace(/\/+$/, "");

// The automated Agentflow rehearsal starts its own loopback fixture; no real provider key may go there.
export const isLocalTestFixture = () => process.env.CREEM_API_KEY === "local-stand-in"
  && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/v1$/.test(apiBase());

function call<T>(path: string, options: CallOptions = {}): Promise<T> {
  const base = apiBase();
  if (base !== TEST_BASE && !isLocalTestFixture()) throw new Error("CIRCUIT ENGINE billing accepts only the CREEM test API.");
  return requestJson<T>(`${base}${path}`, {
    service: "creem",
    headers: { "x-api-key": requireEnv("CREEM_API_KEY") },
    ...options,
  });
}

/** Creating calls carry no idempotency key, so a 5xx is not retried. */
const create = <T>(path: string, body: unknown) => call<T>(path, { method: "POST", body, retryServerErrors: false });

const account = (id: string) => `/customer-credits/accounts/${encodeURIComponent(id)}`;

function movement<T>(accountId: string, side: "debit" | "credit", { amount, reference, idempotency_key }: Movement) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`credit amount must be a positive integer: ${amount}`);
  return call<T>(`${account(accountId)}/${side}`, {
    method: "POST",
    body: { amount: String(amount), reference, idempotency_key },
  });
}

export const searchProducts = (query: { page_size?: number } = {}, options: CallOptions = {}) =>
  call<{ items: Product[]; pagination: { total_records: number } }>(
    `/products/search${query.page_size ? `?page_size=${query.page_size}` : ""}`,
    options,
  );

export const createProduct = (input: CreateProductInput) => create<Product>("/products", input);

export const createCheckout = (input: CreateCheckoutInput) => create<Checkout>("/checkouts", input);

/** A credit account needs an existing CREEM customer. */
export const createCustomer = (input: { email: string; name?: string }) => create<Customer>("/customers", input);

export const createAccount = (input: { customer_id: string; name: string; unit_label: string }) =>
  create<CreditAccount>("/customer-credits/accounts", input);

export async function getBalance(accountId: string): Promise<number> {
  const { balance } = await call<{ balance: string }>(`${account(accountId)}/balance`);
  return Number(balance);
}

/** HTTP 422 (ApiError) when the balance is too low. */
export const debit = (accountId: string, input: Movement) => movement<CreditTransaction>(accountId, "debit", input);

export const credit = (accountId: string, input: Movement) => movement<CreditTransaction>(accountId, "credit", input);

/** Safe to repeat: a second reverse of the same transaction returns the first reversal (seen on the test API). */
export const reverse = (accountId: string, { transaction_id }: { transaction_id: string }) =>
  call<CreditTransaction>(`${account(accountId)}/reverse`, { method: "POST", body: { transaction_id } });

export const listEntries = (accountId: string, limit = 50) =>
  call<{ data: CreditEntry[]; has_more: boolean }>(`${account(accountId)}/entries?limit=${limit}`);

/** null when no customer has that email (the API answers 404). */
export async function findCustomerByEmail(email: string): Promise<Customer | null> {
  try {
    return await call<Customer>(`/customers?email=${encodeURIComponent(email)}`);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

export const listAccounts = (customerId: string) =>
  call<{ data: CreditAccount[] }>(`/customer-credits/accounts?customer_id=${encodeURIComponent(customerId)}`);

/** A debit refused because the balance is too low: HTTP 422, error.code insufficient_balance. */
export function isInsufficientBalance(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 422) return false;
  const code = (error.body as { error?: { code?: string } } | null)?.error?.code;
  return code === "insufficient_balance";
}

export interface Webhook {
  id: string;
  url: string;
  status: string;
  events: string[];
  /** Only in the answer to the create call. */
  secret?: string;
}

export const registerWebhook = (input: { url: string; name: string; events: string[] }) =>
  create<Webhook>("/webhooks", input);

/** Header `creem-signature` is the hex HMAC-SHA256 of the raw request body with the webhook secret. */
export function verifyWebhook(rawBody: string, signature: string | null, secret: string): boolean {
  if (!signature || !secret) return false;
  const expected = Buffer.from(createHmac("sha256", secret).update(rawBody).digest("hex"));
  const given = Buffer.from(signature.trim().toLowerCase());
  return expected.length === given.length && timingSafeEqual(expected, given);
}
