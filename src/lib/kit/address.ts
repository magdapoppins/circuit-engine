import { hex } from "../driver/spec";
import type { Circuit } from "./circuit";
import { normPin, type AddressRow, type Level } from "./facts";

type AddressCircuit = Pick<Circuit, "mcu"> & {
  part: { variant: Circuit["part"]["variant"]; pins: readonly Pick<Circuit["part"]["pins"][number], "name" | "net" | "role">[] };
  datasheet: Pick<Circuit["datasheet"], "address_pins" | "address_table" | "source_url">;
};

type AddressError = { error: string };

/** Resolve only a complete, unambiguous datasheet row. Pin nets, not derived strap labels, are authoritative. */
export function resolveAddressRow(circuit: AddressCircuit, tablePage?: number): { row: AddressRow; how: string } | AddressError {
  const { part, mcu, datasheet } = circuit;
  const table = datasheet.address_table;
  if (!table.length) return { error: "No address table was agreed from the datasheet" };
  const source = tablePage === undefined ? `datasheet table: ${datasheet.source_url}` : `datasheet table p.${tablePage}`;
  const netFor: Record<Level, string | null> = {
    GND: mcu.ground_net, SUPPLY: mcu.rail.net, SDA: mcu.sda.net, SCL: mcu.scl.net, OPEN: null,
  };
  const names = new Map<string, string>();
  for (const name of datasheet.address_pins) names.set(normPin(name), name);
  // The fact builder derives address_pins from surviving rows. A selector agreed in the pin table
  // must still participate, even if it is missing from every surviving address row.
  for (const pin of part.pins) {
    const key = normPin(pin.name);
    if (pin.role === "address" && !names.has(key)) names.set(key, pin.name);
  }

  const levels = new Map<string, Level>();
  const ties: string[] = [];
  for (const [key, name] of names) {
    const pins = part.pins.filter((pin) => normPin(pin.name) === key);
    if (pins.length !== 1) return { error: `${name} must identify exactly one circuit pin` };
    const net = pins[0].net;
    const matches = (Object.keys(netFor) as Level[]).filter((level) => netFor[level] === net);
    if (matches.length !== 1) return { error: `${name} is on ${net}: not an unambiguous address strap net` };
    const level = matches[0];
    levels.set(key, level);
    ties.push(level === "OPEN" ? `${name} floating` : `${name} on ${level === "SUPPLY" ? net : level}`);
  }

  const matchingRows = table.filter((row) => {
    const straps = Object.entries(row.straps);
    if (!levels.size) {
      return !straps.length && (row.variant === null ? table.length === 1 : row.variant === part.variant);
    }
    const keys = straps.map(([name]) => normPin(name));
    return straps.length === levels.size && new Set(keys).size === levels.size &&
      straps.every(([, level], i) => levels.has(keys[i]) && levels.get(keys[i]) === level);
  });
  if (!matchingRows.length) {
    const setting = ties.join(" and ") || (part.variant ? `Variant ${part.variant}` : "No fixed-address variant selected");
    return { error: `${setting}: not allowed by the agreed ${source}` };
  }
  if (matchingRows.length !== 1) return { error: `Multiple rows in the ${source} match the circuit` };
  const [row] = matchingRows;
  if (!Number.isInteger(row.address) || row.address <= 0x02 || row.address > 0x7f) {
    return { error: `Invalid 7-bit address in the ${source}` };
  }
  const setting = ties.length === 1 ? `${ties[0]} selects` : ties.length ? `${ties.join(" and ")} select`
    : row.variant ? `Variant ${row.variant} selects` : "Fixed address";
  return { row, how: `${setting} ${hex(row.address)} (${source})` };
}

/** Pass the table page when independently known: current kit facts retain the source URL, not a page number. */
export function resolveAddress(circuit: AddressCircuit, tablePage?: number): { address: number; how: string } | AddressError {
  const result = resolveAddressRow(circuit, tablePage);
  return "error" in result ? result : { address: result.row.address, how: result.how };
}

/** A device on the current bus segment. A mux is also an addressed device on its upstream side. */
export interface I2cDevice {
  id: string;
  circuit: AddressCircuit;
  mux?: {
    selectedChannels: readonly number[];
    channels: Readonly<Partial<Record<number, readonly I2cDevice[]>>>;
  };
}

/** Scan one controller's reachable bus at one selection state. Selected channels share its address space. */
export function findAddressCollisions(devices: readonly I2cDevice[]) {
  const byAddress = new Map<number, string[]>();
  const errors: { device: string; error: string }[] = [];
  const visit = (segment: readonly I2cDevice[]) => {
    for (const { id, circuit, mux } of segment) {
      const resolved = resolveAddress(circuit);
      if ("error" in resolved) errors.push({ device: id, error: resolved.error });
      else {
        const peers = byAddress.get(resolved.address);
        if (peers) peers.push(id);
        else byAddress.set(resolved.address, [id]);
      }
      if (mux) {
        for (const channel of new Set(mux.selectedChannels)) visit(mux.channels[channel] ?? []);
      }
    }
  };
  visit(devices);
  const collisions = [...byAddress].filter(([, devices]) => devices.length > 1)
    .map(([address, devices]) => ({ address, devices }));
  return { collisions, errors };
}
