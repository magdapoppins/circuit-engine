import { apiError, handle } from "@/lib/api";
import { verifyWebhook } from "@/lib/creem";
import { isSubscriptionEvent, recordPlanCheckout, settleSubscription } from "@/lib/creem-subscriptions";
import { getDb } from "@/lib/db";
import { settleCheckout, type CompletedCheckout } from "@/lib/ledger";

interface CreemEvent {
  id?: string;
  eventType?: string;
  type?: string;
  created_at?: number;
  object?: { mode?: string };
}

export const POST = (request: Request) =>
  handle(async () => {
    // The signature covers the exact bytes, so read the body as text before parsing it.
    const raw = await request.text();
    const secret = process.env.CREEM_WEBHOOK_SECRET;
    if (!secret) return apiError(500, "webhook_not_configured", "CREEM_WEBHOOK_SECRET is not set.");
    if (!verifyWebhook(raw, request.headers.get("creem-signature"), secret)) {
      return apiError(401, "bad_signature", "creem-signature does not match the body.");
    }

    let event: CreemEvent;
    try {
      event = JSON.parse(raw) as CreemEvent;
    } catch {
      return apiError(400, "invalid_json", "The body is not JSON.");
    }
    const type = event?.eventType ?? event?.type;
    if (typeof event?.id !== "string" || !event.id || typeof type !== "string" || !type) {
      return apiError(400, "invalid_event", "The event has no id or type.");
    }
    const mode = event.object?.mode;
    if (mode && mode !== "test" && mode !== "sandbox") {
      return apiError(400, "sandbox_only", "This endpoint only handles CREEM test events.");
    }
    const db = getDb();
    if (isSubscriptionEvent(type)) {
      if (db.prepare("SELECT 1 FROM webhook_events WHERE id = ?").get(event.id)) {
        return Response.json({ received: true, duplicate: true });
      }
      // Both the remote credit and the local receipt are independently idempotent. Persist delivery
      // only after settlement, so a process exit between the remote credit and SQLite remains retryable.
      const result = await settleSubscription(type, event.id, event.object, event.created_at);
      db.prepare("INSERT OR IGNORE INTO webhook_events (id, type, payload_json, result) VALUES (?, ?, ?, ?)")
        .run(event.id, type, raw, result);
      return Response.json({ received: true, result });
    }

    // Unlike subscriptions, legacy fallback pack settlement consults the current balance.
    // Claim a pack event before any await, so concurrent copies cannot both do that work.
    const claimed = db
      .prepare("INSERT OR IGNORE INTO webhook_events (id, type, payload_json, result) VALUES (?, ?, ?, 'processing')")
      .run(event.id, type, raw).changes;
    if (!claimed) return Response.json({ received: true, duplicate: true });
    let result: string;
    try {
      const checkout = (event.object ?? {}) as CompletedCheckout;
      result = type === "checkout.completed" ? await settleCheckout(checkout, undefined, undefined, event.id) : "logged";
      if (result === "subscription_checkout") await recordPlanCheckout(checkout, event.id);
    } catch (error) {
      // Release the claim so CREEM's retry of this event settles it; settling is idempotent by checkout id.
      db.prepare("DELETE FROM webhook_events WHERE id = ?").run(event.id);
      throw error;
    }
    db.prepare("UPDATE webhook_events SET result = ? WHERE id = ?").run(result, event.id);
    console.log(`creem webhook ${event.id} ${type}: ${result}`);
    return Response.json({ received: true, result });
  });
