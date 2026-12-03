// The mock order and the wording around it. Nothing here talks to a fab: the "order" is a yes or a no.
import { parseRequest } from "../check/api";
import { fingerprint, type DesignInput, type Fingerprint } from "./hash";

export const MOCK_NOTE = "mock order: nothing is manufactured";
export const PASS_MEANS = 'A pass means "firmware and wiring agree with the datasheet in simulation", never "the board will work".';

export type ParsedOrder = { ok: true; design: DesignInput; fp: Fingerprint; key: string | null } | { ok: false; message: string };

/** {netlist, firmware_files | firmware_hash, parts, mcu_ref?, key?}: the design as it would be ordered now. */
export function parseOrder(body: Record<string, unknown>, headerKey?: string | null): ParsedOrder {
  const hashOnly = body.firmware_files === undefined && body.firmware === undefined;
  if (hashOnly && (typeof body.firmware_hash !== "string" || !/^[0-9a-f]{64}$/.test(body.firmware_hash))) {
    return { ok: false, message: "Send firmware_files ([{path, content}]) or firmware_hash (the 64-hex firmware hash the check returned)." };
  }
  // The check's own parser decides what a netlist, a firmware file and a part mapping may look like.
  const parsed = parseRequest(hashOnly ? { ...body, firmware_files: [{ path: "hash-only.ino", content: "" }] } : body);
  if (!parsed.ok) return parsed;
  const rawKey = body.key ?? body.order_key ?? headerKey;
  if (rawKey !== undefined && rawKey !== null && (typeof rawKey !== "string" || rawKey.length > 200)) return { ok: false, message: "key must be the order key string (fak_...)." };
  const design: DesignInput = { netlist: parsed.input.netlist, parts: parsed.input.parts, mcu: parsed.input.mcu, ...(hashOnly ? { firmware_hash: body.firmware_hash as string } : { firmware: parsed.input.firmware }) };
  try {
    return { ok: true, design, fp: fingerprint(design), key: typeof rawKey === "string" && rawKey.trim() ? rawKey.trim() : null };
  } catch (error) {
    return { ok: false, message: `The netlist could not be read (${error instanceof Error ? error.message : String(error)}).` };
  }
}
