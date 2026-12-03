import { apiError, customerFrom, observeApi, readBody, unauthorized } from "@/lib/api";
import { trackApiItem } from "@/lib/api-events";
import { DRIVER_ITEM_CREDITS, readItem, runDriverJob, type DriverInput } from "@/lib/driver/job";
import { balance, charge, newId, paymentRequired } from "@/lib/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** Accepts the part, debits it and answers at once; the pipeline runs in the background (poll the item). */
export const POST = (request: Request) =>
  observeApi("POST /api/v1/driver", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const body = await readBody(request);
    const mpn = text(body.mpn);
    if (!mpn || mpn.length > 60) return apiError(400, "invalid_request", "mpn is required (a part number, at most 60 characters).");
    const target = text(body.target) ?? "esp32";
    if (target !== "esp32") return apiError(400, "invalid_request", "target must be esp32.");
    const datasheetUrl = text(body.datasheet_url);
    if (datasheetUrl && !/^https?:\/\//.test(datasheetUrl)) return apiError(400, "invalid_request", "datasheet_url must be an http(s) URL.");
    const input: DriverInput = { mpn, manufacturer: text(body.manufacturer), datasheet_url: datasheetUrl, target };

    const itemId = newId("itm");
    trackApiItem(itemId, false);
    const charged = await charge(customer.id, itemId, DRIVER_ITEM_CREDITS, { kind: "driver", input: { ...input }, status: "pending" });
    if (!charged.ok) return paymentRequired(DRIVER_ITEM_CREDITS, await balance(customer.id), charged.checkout_url);

    void runDriverJob(itemId, input).catch((error: unknown) => console.error(`driver item ${itemId}:`, error));
    return Response.json({ item: readItem(itemId, customer.id) }, { status: 202 });
  });
