// Offline fault enumeration for stored kits; never runs a gate or talks to hardware.
import { createHash } from "node:crypto";
import type { LibraryFile } from "../src/lib/driver/generate";
import { hex, type Spec } from "../src/lib/driver/spec";
import { withNets, type Circuit } from "../src/lib/kit/circuit";
import { normPin } from "../src/lib/kit/facts";
import { plantDriverFaults } from "../src/lib/kit/mutants";

export type BoardFault = { id: string; touched: string[] } & (
  | { kind: "strap"; pin: string; net: string | null }
  | { kind: "supply"; pin: string; net: string }
  | { kind: "swap"; sda: string; scl: string }
  | { kind: "pullup-remove"; ref: string }
  | { kind: "pullup-value"; ref: string; ohm: number }
  | { kind: "gpio"; line: "sda" | "scl"; gpio: number }
);

// Classic ESP32 chip namespace, not a list of safe or exposed board pins.
const ESP32_GPIOS = Array.from({ length: 40 }, (_, n) => n)
  .filter(n => n <= 19 || (n >= 21 && n <= 23) || (n >= 25 && n <= 27) || n >= 32);
const BREAKOUT = "5V";

export function boardFaults(circuit: Circuit): { faults: BoardFault[]; unchanged: string[] } {
  const faults: BoardFault[] = [];
  const unchanged: string[] = [];
  const add = (fault: BoardFault, same = false) => {
    if (same) unchanged.push(fault.id);
    else faults.push(fault);
  };
  const { part, mcu, datasheet } = circuit;
  const strapPins = new Set([...datasheet.address_pins, ...datasheet.address_table.flatMap(row => Object.keys(row.straps))]
    .map(name => {
      const key = normPin(name);
      return part.pins.find(pin => normPin(pin.name) === key)
        ?? part.pins.find(pin => pin.name.split(/[/,() ]+/).some(alias => normPin(alias) === key));
    }));
  const rails = new Set([mcu.ground_net, mcu.rail.net, ...circuit.nets.filter(n => n.kind === "rail").map(n => n.name), BREAKOUT]);
  for (const pin of part.pins) {
    const touched = [`${part.ref}.${pin.number}`];
    if (pin.role === "address" || strapPins.has(pin)) {
      for (const [level, net] of [["GND", mcu.ground_net], ["VDD", mcu.rail.net], ["SDA", mcu.sda.net], ["SCL", mcu.scl.net], ["floating", null]] as const) {
        add({ id: `strap:${pin.name}[${pin.number}]->${level}`, kind: "strap", touched, pin: pin.number, net }, pin.net === net);
      }
    }
    if (pin.role === "supply") {
      for (const net of rails) {
        add({ id: `supply:${pin.name}[${pin.number}]->${net}`, kind: "supply", touched, pin: pin.number, net }, pin.net === net);
      }
    }
  }
  const sda = part.pins.filter(pin => pin.role === "i2c_sda");
  const scl = part.pins.filter(pin => pin.role === "i2c_scl");
  if (sda.length === 1 && scl.length === 1) {
    const [data, clock] = [sda[0], scl[0]];
    add({ id: `swap:SDA[${data.number}]<->SCL[${clock.number}]`, kind: "swap",
      touched: [`${part.ref}.${data.number}`, `${part.ref}.${clock.number}`], sda: data.number, scl: clock.number }, data.net === clock.net);
  }
  for (const p of circuit.passives.filter(p => p.purpose === "pullup")) {
    const touched = [p.ref];
    add({ id: `pullup:${p.ref}->removed`, kind: "pullup-remove", touched, ref: p.ref });
    for (const ohm of [1000, 4700, 10000, 100000]) {
      add({ id: `pullup:${p.ref}->${ohm}ohm`, kind: "pullup-value", touched, ref: p.ref, ohm }, p.value === ohm);
    }
  }
  for (const line of ["sda", "scl"] as const) {
    for (const gpio of ESP32_GPIOS) {
      add({ id: `gpio:${line.toUpperCase()}->GPIO${gpio}`, kind: "gpio", touched: [`ESP32.${line}`], line, gpio }, mcu[line].gpio === gpio);
    }
  }
  return { faults, unchanged };
}

export function applyBoardFaults(circuit: Circuit, faults: readonly BoardFault[]): Circuit {
  const copy = structuredClone(circuit);
  const pin = (number: string) => {
    const pin = copy.part.pins.find(p => p.number === number);
    if (!pin) throw new Error(`Unknown board fault pin ${number}`);
    return pin;
  };
  const rewire = (number: string, net: string | null, id: string) =>
    Object.assign(pin(number), { net, no_connect: false, why: id });
  for (const fault of faults) {
    switch (fault.kind) {
      case "strap": case "supply": rewire(fault.pin, fault.net, fault.id); break;
      case "swap": {
        const { net: data } = pin(fault.sda);
        const { net: clock } = pin(fault.scl);
        rewire(fault.sda, clock, fault.id);
        rewire(fault.scl, data, fault.id);
        break;
      }
      case "pullup-remove": copy.passives = copy.passives.filter(p => p.ref !== fault.ref); break;
      case "pullup-value": copy.passives.find(p => p.ref === fault.ref)!.value = fault.ohm; break;
      case "gpio": copy.mcu[fault.line].gpio = fault.gpio; break;
    }
  }
  const rebuilt = withNets(copy);
  // withNets derives membership, but classifies only the MCU rail. Preserve
  // other declared rails and annotate the hypothetical breakout when connected.
  const extraRails = new Map<string, number | null>();
  if (faults.some(f => f.kind === "supply" && f.net === BREAKOUT)) extraRails.set(BREAKOUT, 5);
  for (const net of circuit.nets) if (net.kind === "rail") extraRails.set(net.name, net.voltage);
  for (const net of rebuilt.nets) {
    const voltage = extraRails.get(net.name);
    if (net.kind === "signal" && voltage !== undefined) {
      net.kind = "rail";
      net.voltage = voltage;
    }
  }
  return rebuilt;
}

export function boardPairs(faults: readonly BoardFault[]): { pairs: [BoardFault, BoardFault][]; incompatible: number } {
  const pairs: [BoardFault, BoardFault][] = [];
  let incompatible = 0;
  for (const [i, a] of faults.entries()) {
    for (let j = i + 1; j < faults.length; j++) {
      const b = faults[j];
      if (a.touched.some(site => b.touched.includes(site))) incompatible++;
      else pairs.push([a, b]);
    }
  }
  return { pairs, incompatible };
}

type DriverFault = { id: string; kind: "register" | "byte-order" | "shift" | "scale"; files: LibraryFile[] };
type Assembly = { site: string; pattern: RegExp; high: string; low: string };

function castedAssembly(method: string, output: string, high: string, low: string): Assembly {
  return { site: `${method}.assembly`, high, low, pattern: new RegExp(String.raw`\b${output} = static_cast<uint16_t>\(\(static_cast<uint16_t>\(${high}\) << 8\) \|\s+static_cast<uint16_t>\(${low}\)\);`, "g") };
}

const adapters = {
  TMP1075: {
    sha256: "8ccdd5d51ec835c91ac01587d2984f2d058a1d6ed01151fd67f58db77dce7b24",
    registers: { REG_TEMPERATURE: 0x00, REG_DEVICE_ID: 0x0F },
    assemblies: [castedAssembly("readRegister", "word", "msb", "lsb")],
    field: "(word >> 4) & 0x0FFF",
    scale: { site: "read_temperature.slope", literal: "static_cast<float>(field) * 0.0625f" },
  },
  TMP117: {
    sha256: "06fc0089290287961beb58fa032b7c19924955e3aa1f6515630d49d3e7c2d40f",
    registers: { REG_TEMP_RESULT: 0x00, REG_DEVICE_ID: 0x0F },
    assemblies: [castedAssembly("readRegister", "value", "high", "low")],
    scale: { site: "read_temperature.TEMPERATURE_SCALE", literal: "static_cast<float>(field) * TEMPERATURE_SCALE" },
  },
  INA226: {
    sha256: "2929bbd475fb87c73027ccddc15d8a249a0f4f0e87a70f3bce53e9a5eae72160",
    registers: { kBusVoltageRegister: 0x02, kDieIdRegister: 0xFF },
    assemblies: [
      { site: "readRegister16.assembly", high: "msb", low: "lsb", pattern: /\bvalue = \(\(uint16_t\)msb << 8\) \| \(uint16_t\)lsb;/g },
      { site: "read_bus_voltage.assembly", high: "msb", low: "lsb", pattern: /\braw = \(\(uint16_t\)msb << 8\) \| \(uint16_t\)lsb;/g },
    ],
    scale: { site: "read_bus_voltage.kBusVoltageScale", literal: "kBusVoltageScale = 0.00125;", half: "kBusVoltageScale = 0.000625;", double: "kBusVoltageScale = 0.0025;" },
  },
  AS6221: {
    sha256: "880a90dd774aff0f89a5aba5e26b1c6063ba2c523790b24466fb4920a304b26c",
    registers: { REG_TEMPERATURE: 0x00 },
    assemblies: [castedAssembly("readRegister16", "word", "msb", "lsb")],
    scale: { site: "read_temperature.TEMPERATURE_SCALE_DENOMINATOR", literal: "TEMPERATURE_SCALE_DENOMINATOR = 128.0f;", half: "TEMPERATURE_SCALE_DENOMINATOR = 256.0f;", double: "TEMPERATURE_SCALE_DENOMINATOR = 64.0f;" },
  },
};

export function driverFaults(spec: Spec, files: LibraryFile[]): { faults: DriverFault[]; sites: string[] } {
  const mpn = spec.mpn.trim().toUpperCase();
  if (!Object.hasOwn(adapters, mpn)) throw new Error(`No reviewed driver fault adapter for ${spec.mpn}`);
  const adapter = adapters[mpn as keyof typeof adapters];
  const implementations = files.filter(file => file.path === "DeviceX.cpp");
  if (implementations.length !== 1) throw new Error(`${mpn}: expected exactly one DeviceX.cpp`);
  const cpp = implementations[0];
  const source = cpp.content;
  // Fail closed on new/missing sites, not just on changes to an edit's own line.
  if (createHash("sha256").update(source).digest("hex") !== adapter.sha256) {
    throw new Error(`${mpn}: DeviceX.cpp differs from the reviewed stored source`);
  }
  const planted = plantDriverFaults(spec, files).planted;
  const faults: DriverFault[] = [];
  const sites: string[] = [];
  const unique = (pattern: string | RegExp, site: string) => {
    if (typeof pattern === "string") pattern = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g");
    const matches = [...source.matchAll(pattern)];
    if (matches.length !== 1) throw new Error(`${mpn}: expected one match for ${site}, got ${matches.length}`);
    return matches[0];
  };
  const add = (kind: DriverFault["kind"], site: string, target: string, match: RegExpMatchArray, replacement: string) => {
    const at = match.index!;
    const content = source.slice(0, at) + replacement + source.slice(at + match[0].length);
    const candidate = files.map(file => file === cpp ? { ...file, content } : file);
    const exact = planted.find(p => p.files.length === candidate.length && p.files.every((file, i) =>
      file.path === candidate[i].path && file.content === candidate[i].content));
    faults.push({ id: `${kind}:${site}:${target}`, kind, files: exact?.files ?? candidate });
  };
  for (const [site, value] of Object.entries(adapter.registers)) {
    sites.push(site);
    const match = unique(`const uint8_t ${site} = ${hex(value)};`, site);
    for (const delta of [-1, 1]) {
      const target = hex((value + delta) & 0xFF);
      add("register", site, `${delta > 0 ? "+1" : "-1"}->${target}`, match, match[0].replace(hex(value), target));
    }
  }
  for (const { site, pattern, high, low } of adapter.assemblies) {
    sites.push(site);
    const match = unique(pattern, site);
    const swapped = match[0].replace(new RegExp(`\\b(${high}|${low})\\b`, "g"), name => name === high ? low : high);
    add("byte-order", site, "swap", match, swapped);
    for (const count of [7, 9]) add("shift", site, `<<${count}`, match, match[0].replace("<< 8", `<< ${count}`));
  }
  if ("field" in adapter) {
    const site = "read_temperature.field";
    sites.push(site);
    const match = unique(adapter.field, site);
    for (const count of [3, 5]) add("shift", site, `>>${count}`, match, match[0].replace(">> 4", `>> ${count}`));
  }
  const { scale } = adapter;
  sites.push(scale.site);
  const match = unique(scale.literal, scale.site);
  add("scale", scale.site, "half", match, "half" in scale ? scale.half : `(${scale.literal}) * 0.5f`);
  add("scale", scale.site, "double", match, "double" in scale ? scale.double : `(${scale.literal}) * 2.0f`);
  return { faults, sites };
}
