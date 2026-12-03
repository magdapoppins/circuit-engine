import { customerFrom, observeApi, readBody, unauthorized } from "@/lib/api";
import { trackApiItem } from "@/lib/api-events";
import { getDb } from "@/lib/db";
import { balance, newId, withCharge } from "@/lib/ledger";

const DEMO_ITEM_CREDITS = 1;

/** The whole "pay only if proven" loop without product logic: {"prove": false} is charged and refunded. */
export const POST = (request: Request) =>
  observeApi("POST /api/v1/demo/item", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const prove = (await readBody(request)).prove !== false;
    const itemId = newId("itm");
    trackApiItem(itemId, true);

    const outcome = await withCharge(customer, itemId, DEMO_ITEM_CREDITS, async () => ({ proven: prove }), {
      kind: "demo",
      input: { prove },
      status: "running",
    });
    if (!outcome.paid) return outcome.response;

    const verdict = { status: prove ? "ok" : "unknown", reasons: [prove ? "demo item proven" : "demo item not proven"], charged: outcome.charged };
    getDb().prepare("UPDATE items SET status = 'done', verdict_json = ? WHERE id = ?").run(JSON.stringify(verdict), itemId);
    return Response.json({
      item: { id: itemId, kind: "demo", status: "done", input: { prove }, verdict },
      charged: outcome.charged,
      credits: outcome.charged ? DEMO_ITEM_CREDITS : 0,
      balance: await balance(customer.id),
    });
  });
