import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { getResearch, renderPrompt } from "@/lib/library/research";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}/prompt", async () => {
    const customer = customerFrom(request);
    if (!customer && request.headers.has("x-api-key")) return unauthorized();
    const target = new URL(request.url).searchParams.get("target") ?? "claude-code";
    if (target !== "claude-code" && target !== "atopile") {
      return apiError(400, "invalid_target", "Target must be claude-code or atopile.");
    }
    const { mpn } = await context.params;
    const research = getResearch(mpn, customer?.id);
    if (!research) return apiError(404, "not_found", "This part is not in the library.");
    return Response.json({
      mpn: research.mpn,
      mcu: research.mcu,
      target,
      verdict: research.verdict,
      prompt: renderPrompt(research, target),
    }, { headers: { "cache-control": "private, no-store" } });
  });
