import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { hasKeptDebit, RELEASE_NOTE } from "@/lib/kit/billing";
import { downloadFiles, loadPart } from "@/lib/library/read";
import { zip } from "@/lib/library/zip";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET: the part's driver and circuit as one zip. Same rule as the kit API: files come with a kept debit for the part. */
export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}/download", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { mpn } = await context.params;
    const part = loadPart(mpn);
    if (!part) return apiError(404, "not_found", "This part is not in the library.");
    if (!part.files.length) return apiError(404, "no_files", "No driver files are stored for this part.");
    if (!hasKeptDebit(customer.id, part.mpn)) return apiError(403, "files_not_released", RELEASE_NOTE);
    return new Response(new Uint8Array(zip(downloadFiles(part))), {
      headers: { "content-type": "application/zip", "cache-control": "private, no-store", "content-disposition": `attachment; filename="circuit-engine-${part.mpn.replace(/[^A-Za-z0-9._-]/g, "_")}.zip"` },
    });
  });
