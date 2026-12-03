import { apiError, customerFrom, observeApi, readBody, unauthorized } from "@/lib/api";
import { noteApiMockOrder } from "@/lib/api-events";
import { CHECK_CREDITS } from "@/lib/check/api";
import { balance, paymentRequired, topupCheckout } from "@/lib/ledger";
import { handleMonitorEvents } from "@/lib/orderkey/expiry";
import { OrderKeyConfigError, validateKey } from "@/lib/orderkey/keys";
import { MOCK_NOTE, parseOrder, PASS_MEANS } from "@/lib/orderkey/order";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

const CHECK_HOW = "Run the check on exactly these files: POST /api/v1/orderkey {netlist, firmware_files, parts} (MCP: firstack_order with run_check). A verdict of contact returns the order key; send it here as `key`.";

/**
 * POST {netlist, firmware_files | firmware_hash, parts, mcu_ref?, key}: a MOCK fab order. Nothing is manufactured,
 * priced or sent anywhere: the answer is only whether this exact design holds a valid order key.
 * No key: 428 if funded for a check, otherwise 402 to fund the check. The order itself costs nothing.
 * 200 key valid for this design hash; 409 design changed; 410 key revoked; 403 invalid key.
 */
export const POST = (request: Request) =>
  observeApi("POST /api/v1/order", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const parsed = parseOrder(await readBody(request), request.headers.get("x-order-key"));
    if (!parsed.ok) return apiError(400, "invalid_request", parsed.message);
    const { fp, key } = parsed;
    const base = { mock: MOCK_NOTE, design_hash: fp.design_hash };

    if (!key) {
      const current = await balance(customer.id);
      if (current < CHECK_CREDITS) {
        return paymentRequired(CHECK_CREDITS, current, (await topupCheckout(customer.id)).checkout_url);
      }
      return Response.json(
        {
          error: "order_key_required",
          next: `Run the check (POST /api/v1/orderkey), ${CHECK_CREDITS} credits kept only on a pass.`,
          order: "refused", ...base,
          what_to_do: { run: "POST /api/v1/orderkey", price: CHECK_CREDITS, balance: current },
          pass_means: PASS_MEANS,
        },
        { status: 428 },
      );
    }

    try {
      // A datasheet change that arrived since the key was issued is handled before the key is trusted.
      await handleMonitorEvents().catch((error) => console.error("order: monitor events not handled:", error));
      const result = validateKey(key, customer.id, fp);
      if (result.status === "valid") {
        noteApiMockOrder();
        return Response.json({ order: "mock-accepted", ...base, key_id: result.id, passed_at: result.issued_at, pass_means: PASS_MEANS });
      }
      if (result.status === "design_changed") {
        return Response.json(
          { error: { code: "design_changed", message: `design changed since it passed: re-run the check. Changed: ${result.changed.join("; ")}.` }, order: "refused", ...base, passed_hash: result.passed_hash, changed: result.changed, what_to_do: CHECK_HOW },
          { status: 409 },
        );
      }
      if (result.status === "revoked") {
        return Response.json({ error: { code: "key_revoked", message: `The order key was revoked: ${result.reason} Re-run the check.` }, order: "refused", ...base, revoked_at: result.revoked_at, what_to_do: CHECK_HOW }, { status: 410 });
      }
      return Response.json({ error: { code: "invalid_key", message: `Not a valid order key: ${result.why}.` }, order: "refused", ...base, what_to_do: CHECK_HOW }, { status: 403 });
    } catch (error) {
      if (error instanceof OrderKeyConfigError) return apiError(503, "orderkey_not_configured", error.message);
      throw error;
    }
  });
