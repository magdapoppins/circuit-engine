import { apiError, customerFrom, observeApi, readBody, unauthorized } from "@/lib/api";
import { addProposal, getProposal, listProposals, recheckProposal } from "@/lib/library/proposals";
import { getPart, loadPart } from "@/lib/library/read";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const text = (value: unknown) => (typeof value === "string" || typeof value === "number" ? String(value).trim() : "");
let rechecking = false;

function citationUrl(value: unknown): string | null {
  const source = text(value);
  if (!source || source.length > 500 || /\s/.test(source)) return null;
  try {
    const url = new URL(source);
    return (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}

/** GET: the correction proposals stored for this part. */
export const GET = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("GET /api/v1/parts/{mpn}/proposals", async () => {
    if (!customerFrom(request)) return unauthorized();
    const { mpn } = await context.params;
    if (!loadPart(mpn)) return apiError(404, "not_found", "This part is not in the library.");
    return Response.json({ proposals: listProposals(mpn) });
  });

/**
 * POST {fact_key, value, source_url, page?, note?}: propose a correction to one fact. It is stored as a proposal
 * and never applied to the agreed facts (201).
 * POST {recheck: "<proposal id>"}: run the gate in a sandbox with that one fact corrected and report whether the
 * stored driver still passes (200). Neither costs credits; neither changes the stored kit.
 */
export const POST = (request: Request, context: { params: Promise<{ mpn: string }> }) =>
  observeApi("POST /api/v1/parts/{mpn}/proposals", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { mpn } = await context.params;
    const loaded = loadPart(mpn);
    if (!loaded) return apiError(404, "not_found", "This part is not in the library.");
    const body = await readBody(request);

    if (body.recheck !== undefined) {
      const proposal = getProposal(text(body.recheck));
      if (!proposal || proposal.mpn !== loaded.mpn) return apiError(404, "not_found", "No such proposal for this part.");
      if (rechecking) return apiError(429, "recheck_busy", "A sandbox re-check is already running. Try again when it finishes.");
      rechecking = true;
      try {
        return Response.json({ proposal: await recheckProposal(proposal, loaded), applied: false });
      } finally {
        rechecking = false;
      }
    }

    const factKey = text(body.fact_key);
    const fact = getPart(loaded.mpn)?.facts.find((candidate) => candidate.key === factKey);
    if (!fact) return apiError(400, "invalid_request", "fact_key must be the key of one of this part's facts (GET /api/v1/parts/:mpn).");
    const value = text(body.value);
    if (!value || value.length > 200) return apiError(400, "invalid_request", "value is required (at most 200 characters).");
    const sourceUrl = citationUrl(body.source_url);
    if (!sourceUrl) return apiError(400, "invalid_request", "source_url must be the http(s) URL of the document the corrected value is printed in, without credentials.");
    const proposal = addProposal({ mpn: loaded.mpn, fact_key: factKey, current: fact.value, proposed: value, source_url: sourceUrl, page: text(body.page) || null, note: text(body.note) || null });
    return Response.json({ proposal, applied: false, note: "Stored as a proposal. The agreed facts are unchanged. POST {recheck: id} runs the gate with this correction in a sandbox." }, { status: 201 });
  });
