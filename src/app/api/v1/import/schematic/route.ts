import { apiError, customerFrom, handle, readBody, unauthorized } from "@/lib/api";
import { importSchematic, SCHEMATIC_LIMIT_BYTES } from "@/lib/check/schematic";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST {schematic: "<text of a .kicad_sch>", file_name?: "board.kicad_sch"}: converts one KiCad 6+ schematic sheet into
 * the netlist text the check reads ({netlist} goes straight into POST /api/v1/check). Free: nothing is debited.
 * Hierarchical sheets are refused with 422 and the reason.
 */
export const POST = (request: Request) =>
  handle(async () => {
    if (!customerFrom(request)) return unauthorized();
    const length = Number(request.headers.get("content-length") ?? 0);
    if (length > SCHEMATIC_LIMIT_BYTES * 1.5) return apiError(413, "too_large", `The schematic is larger than ${SCHEMATIC_LIMIT_BYTES / 1e6} MB.`);
    const body = await readBody(request);
    if (typeof body.schematic !== "string" || !body.schematic.trim()) return apiError(400, "invalid_request", "schematic is required: the text of a .kicad_sch file.");
    const fileName = typeof body.file_name === "string" && /^[\w.-]{1,120}$/.test(body.file_name) ? body.file_name : "schematic.kicad_sch";
    try {
      const imported = importSchematic(body.schematic, fileName);
      return Response.json({ netlist: imported.netlist, components: imported.components, nets: imported.nets, warnings: imported.warnings });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return apiError(422, "schematic_not_imported", `The schematic could not be imported: ${message}`);
    }
  });
