import { apiError, customerFrom, observeApi, unauthorized } from "@/lib/api";
import { handleMonitorEvents } from "@/lib/orderkey/expiry";
import { designHashFromComponents } from "@/lib/orderkey/hash";
import { OrderKeyConfigError, validateKey } from "@/lib/orderkey/keys";
import { PASS_MEANS } from "@/lib/orderkey/order";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

/** Check a signed Order key against locally computed hashes, without uploading sources or placing an order. */
export const GET = async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const response = await observeApi("GET /api/v1/orderkey/{id}/verify", async () => {
    const customer = customerFrom(request);
    if (!customer) return unauthorized();
    const { id } = await params;
    const key = request.headers.get("x-order-key") ?? "";
    const ref = /^fak_(ok_[a-f0-9]{18})\.[A-Za-z0-9_-]{43}$/.exec(key)?.[1];
    if (!ref || ref !== id) return apiError(403, "invalid_key", "Send the signed key for this ID in x-order-key.");

    const query = new URL(request.url).searchParams;
    const readHash = (name: string) => {
      const entries = query.getAll(name);
      return entries.length === 1 && /^[0-9a-f]{64}$/.test(entries[0]) ? entries[0] : null;
    };
    const netlist = readHash("netlist_hash");
    const firmware = readHash("firmware_hash");
    const mapping = readHash("mapping_hash");
    if (!netlist || !firmware || !mapping) {
      return apiError(400, "invalid_request", "Send netlist_hash, firmware_hash and mapping_hash as lowercase SHA-256 hex strings.");
    }
    const fp = { netlist, firmware, mapping, files: null, design_hash: designHashFromComponents(netlist, firmware, mapping) };
    try {
      let result = validateKey(key, customer.id, fp);
      if (result.status === "invalid") return apiError(403, "invalid_key", "Not a valid Order key for this customer.");
      if (result.status !== "revoked") {
        await handleMonitorEvents();
        result = validateKey(key, customer.id, fp);
      }
      if (result.status === "valid") return Response.json({ ...result, pass_means: PASS_MEANS });
      if (result.status === "revoked") return Response.json(result, { status: 410 });
      if (result.status === "design_changed") return Response.json({ ...result, status: "changed" }, { status: 409 });
      return apiError(403, "invalid_key", "Not a valid Order key for this customer.");
    } catch (error) {
      if (error instanceof OrderKeyConfigError) return apiError(503, "orderkey_not_configured", error.message);
      throw error;
    }
  });
  response.headers.set("cache-control", "no-store");
  return response;
};
