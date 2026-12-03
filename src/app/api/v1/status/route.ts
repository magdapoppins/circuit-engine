// GET /api/v1/status?mpn=...&manufacturer=... : the status line of a kit. Not billed.
import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { withoutProviderCost } from "@/lib/kit/billing";
import { hasStoredKit, normaliseMpn } from "@/lib/kit/kit";
import { getStatus } from "@/lib/status";

export const dynamic = "force-dynamic";

const PART = /^[A-Za-z0-9][A-Za-z0-9 ._+/#()&,-]{1,63}$/;

export const GET = (request: Request) =>
  observeApi("GET /api/v1/status", async () => {
    // Not billed, but a lookup spends Keenable credits: customers only.
    if (!customerFrom(request)) return unauthorized();
    const query = new URL(request.url).searchParams;
    const mpn = query.get("mpn")?.trim() ?? "";
    const manufacturer = query.get("manufacturer")?.trim() ?? "";
    if (!PART.test(mpn)) return apiError(400, "bad_request", "Send mpn: the full orderable manufacturer part number.");
    if (manufacturer && !PART.test(manufacturer)) return apiError(400, "bad_request", "manufacturer is not a name.");
    // The status line is part of a kit, not a lookup on its own: `kit` names the stored kit it belongs to
    // (default: the part number itself, which must then be a kit's part number or start with one).
    const kit = normaliseMpn(query.get("kit")?.trim() || mpn);
    const outRoot = process.env.KIT_OUT_ROOT ? `${process.env.KIT_OUT_ROOT}/kit` : undefined;
    if (!hasStoredKit(kit, outRoot) || !normaliseMpn(mpn).startsWith(kit)) return apiError(404, "no_kit", "No kit is stored for this part. POST /api/v1/kit generates one; its status line is then available here (kit=<the kit's part number>).");
    return Response.json(withoutProviderCost(await getStatus(mpn, { manufacturer: manufacturer || undefined })));
  });
