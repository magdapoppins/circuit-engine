// A closed grammar for FirstAck's emitted circuit, not an atopile interpreter. Uploaded text is never compiled.
import { GND, RAIL, SCL, SDA } from "./circuit";

export const MAX_ATO_LENGTH = 32_768;
const imports = new Set(["ElectricPower", "Electrical", "I2C", "Resistor", "Capacitor"]);
const interfaceNets = new Map([["power.hv", RAIL], ["power.lv", GND], ["i2c.sda.line", SDA], ["i2c.scl.line", SCL]]);
const units = new Map([["p", 1e-12], ["n", 1e-9], ["u", 1e-6], ["m", 1e-3], ["", 1], ["k", 1e3], ["M", 1e6]]);

type Line = { line: number; text: string };
export type Unsupported = { line: number | null; construct: string };
export type ReviewPin = { number: string; name: string; net: string | null; line: number };
export type ReviewPassive = { ref: string; kind: "resistor" | "capacitor"; value: number; a: string; b: string; line: number };
export type ModuleWiring = { module: string; supply: [number, number] | null; pins: ReviewPin[]; passives: ReviewPassive[] };
type Block = { header: Line; body: Line[] };

export function parseAtoModule(source: string): { ok: true; wiring: ModuleWiring } | { ok: false; unsupported: Unsupported[] } {
  const unsupported: Unsupported[] = [];
  const reject = (line: Line | undefined, what: string) => {
    if (unsupported.length < 24) unsupported.push({ line: line?.line ?? null, construct: what });
  };
  if (source.length > MAX_ATO_LENGTH) return { ok: false, unsupported: [{ line: null, construct: "module source is too large" }] };
  const seenImports = new Set<string>();
  const blocks = new Map<string, Block>();
  let current: Block | undefined;
  for (const [i, raw] of source.split(/\r?\n/).entries()) {
    const text = raw.split("#", 1)[0].trimEnd();
    if (!text.trim()) continue;
    const line = { line: i + 1, text: text.trim() };
    const header = /^(component|module) ([A-Za-z_][A-Za-z0-9_]*):$/.exec(text);
    const imported = /^import (\w+)$/.exec(text)?.[1];
    if (header) {
      const [, type, name] = header;
      if (blocks.has(name) || !(type === "component" ? name.endsWith("_IC") : name.endsWith("_Module") || name === "Example" || name === "ESP32_Stub")) {
        reject(line, "duplicate or unsupported component/module declaration");
        current = undefined;
      } else {
        current = { header: line, body: [] };
        blocks.set(name, current);
      }
    } else if (imported && imports.has(imported) && !blocks.size && !seenImports.has(imported)) {
      seenImports.add(imported);
    } else if (current && /^ {4}\S/.test(text)) current.body.push(line);
    else reject(line, "expected a built-in import, emitted declaration, or four-space module statement");
  }
  const names = [...blocks.keys()];
  const components = names.filter((x) => x.endsWith("_IC"));
  const modules = names.filter((x) => x.endsWith("_Module"));
  const [component] = components;
  const [module] = modules;
  if (components.length !== 1 || modules.length !== 1 || module?.slice(0, -7) !== component?.slice(0, -3)) {
    reject(undefined, "expected exactly one matching <part>_IC and <part>_Module");
    return { ok: false, unsupported };
  }

  const stub = blocks.get("ESP32_Stub");
  const example = blocks.get("Example");
  function exactBlock(block: Block | undefined, required: string[]) {
    if (!block) return;
    const missing = new Set(required);
    for (const line of block.body) if (!missing.delete(line.text)) reject(line, "only the unmodified CIRCUIT ENGINE ESP32 example wrapper is supported");
    if (missing.size) reject(block.header, "incomplete CIRCUIT ENGINE ESP32 example wrapper");
  }
  if (!!stub !== !!example) reject((stub ?? example)?.header, "include both ESP32_Stub and Example or omit both");
  exactBlock(stub, ["power_rail = new ElectricPower", "i2c = new I2C"]);
  exactBlock(example, ["esp32 = new ESP32_Stub", "esp32.power_rail.voltage = 3.3V +/- 5%", `dev = new ${module}`, "esp32.power_rail ~ dev.power", "esp32.i2c ~ dev.i2c"]);

  const pins = new Map<string, ReviewPin>();
  const numbers = new Set<string>();
  for (const line of blocks.get(component)!.body) {
    const match = /^signal ([A-Za-z_]\w*) ~ pin ([A-Za-z0-9_]+)$/.exec(line.text);
    if (!match) { reject(line, "expected signal <name> ~ pin <number>"); continue; }
    const [, name, number] = match;
    if (pins.has(name) || numbers.has(number)) { reject(line, "duplicate signal name or physical pin number"); continue; }
    pins.set(name, { number, name, net: null, line: line.line });
    numbers.add(number);
  }
  if (!pins.size) reject(blocks.get(component)!.header, "the sensor component has no pin declarations");

  const body = blocks.get(module)!.body;
  const expected = new Map([["power", "ElectricPower"], ["i2c", "I2C"], ["ic", component]]);
  const instances = new Map<string, { type: string; line: Line }>();
  const nets = new Map(interfaceNets);
  const assignments: Line[] = [];
  for (const line of body) {
    const instance = /^([A-Za-z_]\w*) = new ([A-Za-z_]\w*)$/.exec(line.text);
    if (!instance) { assignments.push(line); continue; }
    const [, ref, type] = instance;
    if (instances.has(ref) || (expected.has(ref) ? type !== expected.get(ref) : !["Electrical", "Resistor", "Capacitor"].includes(type))) {
      reject(line, "duplicate instance or unsupported type/interface");
      continue;
    }
    if (type !== component && !seenImports.has(type)) reject(line, "missing import for an emitted built-in interface or passive");
    instances.set(ref, { type, line });
    if (type === "Electrical") nets.set(ref, `extra:${ref}`);
  }
  for (const ref of expected.keys()) if (!instances.has(ref)) reject(blocks.get(module)!.header, `missing ${ref} interface or sensor instance`);

  const values = new Map<string, number>();
  const bridges = new Map<string, { a: string; b: string; line: number }>();
  let supply: ModuleWiring["supply"] = null;
  for (const line of assignments) {
    const t = line.text;
    const assertion = /^assert power\.voltage within (-?\d+(?:\.\d+)?)V to (-?\d+(?:\.\d+)?)V$/.exec(t);
    if (assertion && supply === null) {
      const min = Number(assertion[1]);
      const max = Number(assertion[2]);
      if (Number.isFinite(min) && Number.isFinite(max) && max >= min) { supply = [min, max]; continue; }
    }
    const wire = /^([\w.]+) ~ ([\w.]+)$/.exec(t);
    if (wire) {
      const [, a, b] = wire;
      const ref = a.startsWith("ic.") ? a : b;
      const pin = ref.startsWith("ic.") ? pins.get(ref.slice(3)) : undefined;
      const net = nets.get(ref === a ? b : a);
      if (!pin || !net || pin.net !== null) reject(line, "expected one defined interface net per sensor pin");
      else Object.assign(pin, { net, line: line.line });
      continue;
    }
    const bridge = /^([\w.]+) ~> ([A-Za-z_]\w*) ~> ([\w.]+)$/.exec(t);
    if (bridge) {
      const [, a, ref, b] = bridge;
      const netA = nets.get(a);
      const netB = nets.get(b);
      if (!netA || !netB || !["Resistor", "Capacitor"].includes(instances.get(ref)?.type ?? "") || bridges.has(ref)) reject(line, "expected one defined two-net bridge per passive");
      else bridges.set(ref, { a: netA, b: netB, line: line.line });
      continue;
    }
    const value = /^([A-Za-z_]\w*)\.(resistance|capacitance) = (\d+(?:\.\d+)?(?:e[+-]?\d+)?)([pnumkM]?)(ohm|F) \+\/- (\d+(?:\.\d+)?)%$/.exec(t);
    if (value) {
      const [, ref, field, amount, prefix, unit, tolerance] = value;
      const type = instances.get(ref)?.type;
      const numeric = Number(amount) * units.get(prefix)!;
      const validUnit = type === "Resistor" ? field === "resistance" && unit === "ohm" : type === "Capacitor" && field === "capacitance" && unit === "F";
      if (!validUnit || !(numeric > 0) || !Number.isFinite(numeric) || Number(tolerance) > 100 || values.has(ref)) reject(line, "expected one positive nominal value and a valid tolerance per passive");
      else values.set(ref, numeric);
      continue;
    }
    reject(line, "statement is outside the emitted module subset");
  }
  const passives: ReviewPassive[] = [];
  for (const [ref, instance] of instances) {
    if (instance.type !== "Resistor" && instance.type !== "Capacitor") continue;
    const value = values.get(ref);
    const bridge = bridges.get(ref);
    if (value === undefined || !bridge) reject(instance.line, "a passive needs a value and a two-net bridge");
    else passives.push({ ref, kind: instance.type === "Resistor" ? "resistor" : "capacitor", value, ...bridge });
  }
  return unsupported.length ? { ok: false, unsupported } : { ok: true, wiring: { module, supply, pins: [...pins.values()], passives } };
}
