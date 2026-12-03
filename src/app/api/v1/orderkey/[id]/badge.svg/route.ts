import { apiError, handle } from "@/lib/api";
import { orderKeyDb } from "@/lib/orderkey/keys";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const colors = { passed: "#1b6d38", changed: "#805d00", revoked: "#a22839" } as const;

/** A public status indicator, not proof: no signature, customer or design details are returned. */
export const GET = async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const response = await handle(async () => {
    const { id } = await params;
    if (!/^ok_[a-f0-9]{18}$/.test(id)) return apiError(404, "not_found", "Order key not found.");
    const hashes = new URL(request.url).searchParams.getAll("design_hash");
    if (hashes.length > 1 || (hashes.length === 1 && !/^[a-f0-9]{64}$/.test(hashes[0]))) {
      return apiError(400, "invalid_request", "design_hash must be a lowercase SHA-256 hex string.");
    }
    const row = orderKeyDb().prepare("SELECT status, design_hash FROM order_keys WHERE id = ?").get(id) as
      | { status: "active" | "revoked"; design_hash: string }
      | undefined;
    if (!row) return apiError(404, "not_found", "Order key not found.");
    const status = row.status === "revoked" ? "revoked" : hashes[0] && hashes[0] !== row.design_hash ? "changed" : "passed";
    // Only the literal status and color are interpolated, never request inputs or stored values.
    return new Response(`<svg xmlns="http://www.w3.org/2000/svg" width="185" height="20" role="img" aria-label="CIRCUIT ENGINE: ${status}"><title>CIRCUIT ENGINE: ${status}</title><g><rect width="185" height="20" rx="3" fill="${colors[status]}"/><path fill="#30343a" d="M3 0h115v20H3a3 3 0 0 1-3-3V3a3 3 0 0 1 3-3Z"/></g><g fill="white" font-family="system-ui,sans-serif" font-size="11" text-anchor="middle"><text x="59" y="14">CIRCUIT ENGINE</text><text x="151" y="14">${status}</text></g></svg>`, {
      headers: { "content-type": "image/svg+xml; charset=utf-8", "x-content-type-options": "nosniff" },
    });
  });
  response.headers.set("cache-control", "no-store");
  return response;
};
