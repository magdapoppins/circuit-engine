// The v1 design fingerprint, shared by the server and the dependency-free npm CLI.
import { createHash } from "node:crypto";
import { parseNetlist } from "../check/netlist-reader.mjs";

/** @param {string} text */
export const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Components by reference and nets by their sorted nodes. Throws when the netlist cannot be read.
 * @param {string} text
 */
export function normaliseNetlist(text) {
  const netlist = parseNetlist(text);
  const components = [...netlist.components.values()]
    .map((c) => [c.ref, c.value, c.part, c.footprint].join("\t"))
    .sort();
  const nets = netlist.nets
    .map((net) => `${net.name}\t${net.nodes.map((n) => `${n.ref}.${n.pin}`).sort().join(",")}`)
    .sort();
  return `components\n${components.join("\n")}\nnets\n${nets.join("\n")}\n`;
}

/** Line endings are not part of the firmware: a checkout on Windows is the same design.
 * @param {string} content
 */
const fileHash = (content) => sha256(content.replace(/\r\n/g, "\n"));

/** @param {Record<string, string>} files */
export function firmwareHash(files) {
  return sha256(Object.keys(files).sort().map((path) => `${path} ${files[path]}`).join("\n"));
}

/** @param {import("../check/board").Mapping[]} parts @param {string} [mcu] */
export const mappingHash = (parts, mcu) =>
  sha256([...parts.map((p) => `${p.ref}=${p.mpn.trim().toUpperCase()}`).sort(), `mcu=${mcu ?? ""}`].join("\n"));

/** @param {string} netlist @param {string} firmware @param {string} mapping */
export function designHashFromComponents(netlist, firmware, mapping) {
  return sha256(`firstack-design-v1\n${netlist}\n${firmware}\n${mapping}`);
}

/** @param {import("./hash").DesignInput} input @returns {import("./hash").Fingerprint} */
export function fingerprint(input) {
  const netlist = sha256(normaliseNetlist(input.netlist));
  const files = input.firmware ? Object.fromEntries(input.firmware.map((f) => [f.path, fileHash(f.content)])) : null;
  const firmware = files ? firmwareHash(files) : (input.firmware_hash ?? "");
  const mapping = mappingHash(input.parts, input.mcu);
  return { netlist, files, firmware, mapping, design_hash: designHashFromComponents(netlist, firmware, mapping) };
}
