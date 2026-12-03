import { createHash } from "node:crypto";
import receipt from "../../../docs/notes/mcp-atopile-receipt.json";
import { hex, type Spec } from "../driver/spec";
import { fmtValue, selectedRow, type Circuit } from "../kit/circuit";
import { normPin, type Level } from "../kit/facts";
import { provenCircuit } from "./proven-circuit";
import { loadPart } from "./read";

const MAKER_SLUG: Record<string, string> = { "texas instruments": "ti", stmicroelectronics: "st" };
const POWER_STATES: Level[] = ["GND", "SUPPLY"];
const BUS_STATES: Level[] = [...POWER_STATES, "SDA", "SCL"];
const PIN_NUMBER = /^\d{1,3}$/;
const SAFE_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const oneLine = (s: string) => s.replace(/\s+/gu, " ").trim();
const pos = (n: number) => Number.isFinite(n) && n > 0;

interface Package { files: Record<string, string> }

/** A draft for the as-run single-rail wiring, not a promise for untested address choices or PCB footprints. */
export function renderAtopilePackage(spec: Spec, circuit: Circuit): Package | null {
  const selected = selectedRow(circuit);
  if (!selected || !Number.isInteger(selected.address) || selected.address < 0 || selected.address > 127) return null;
  const device = circuit.mpn.toLowerCase();
  const rawMaker = spec.manufacturer?.toLowerCase().trim() ?? "";
  const vendor = Object.hasOwn(MAKER_SLUG, rawMaker) ? MAKER_SLUG[rawMaker] : rawMaker.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (!SAFE_NAME.test(device) || !SAFE_NAME.test(vendor)) return null;
  const name = `${vendor}-${device}`;
  const moduleName = `${device.replaceAll("-", "_")}_driver`;
  const chip = `${device.replaceAll("-", "_")}_pins`;
  const { rail, ground_net, sda, scl } = circuit.mcu;
  const { pins } = circuit.part;
  if (new Set(pins.map(({ number }) => number)).size !== pins.length || pins.some(({ number }) => !PIN_NUMBER.test(number))) return null;
  if (!pins.some((pin) => pin.role === "supply" && pin.net === rail.net) || !pins.some((pin) => pin.role === "ground" && pin.net === ground_net) ||
      !pins.some((pin) => pin.role === "i2c_sda" && pin.net === sda.net) || !pins.some((pin) => pin.role === "i2c_scl" && pin.net === scl.net)) return null;
  const bounds = circuit.datasheet.supply;
  if (!bounds.length || pins.some((pin) => pin.role === "supply" && (pin.net !== rail.net || !bounds.some((bound) => normPin(bound.pin) === normPin(pin.name))))) return null;
  const low = Math.max(...bounds.map((x) => x.min_v));
  const high = Math.min(...bounds.map((x) => x.max_v));
  if (!pos(low) || !pos(high) || low > rail.voltage || high < rail.voltage) return null;

  const lines = [
    `# FirstAck ${device} draft. No footprint, manufacturer SKU or PCB layout is selected.`,
    `# ${oneLine(circuit.source_url)}; ${oneLine(spec.datasheet_revision ?? "revision not recorded")}`,
    ...["ElectricPower", "Electrical", "I2C", "Capacitor", "Resistor", "Addressor"].map((name) => `import ${name}`),
    "",
    `component ${chip}:`,
    ...pins.map((pin) => `    signal p${pin.number} ~ pin ${pin.number}  # ${oneLine(pin.name)} (${pin.role})`),
    "",
    `module ${moduleName}:`,
    "    power = new ElectricPower",
    `    assert power.voltage within ${low}V to ${high}V`,
    "    i2c = new I2C",
    `    i2c.address = ${hex(selected.address)}`,
    `    sensor = new ${chip}`,
  ];
  const nets = new Map<string, string>([[rail.net, "power.hv"], [ground_net, "power.lv"], [sda.net, "i2c.sda.line"], [scl.net, "i2c.scl.line"]]);
  const strapNames = circuit.datasheet.address_pins;
  const pinsByStrap = new Map(strapNames.map((name) => [normPin(name), pins.find((pin) => normPin(pin.name) === normPin(name))]));
  for (const pin of pins) {
    if (pin.net === null || pinsByStrap.has(normPin(pin.name))) continue;
    if (!nets.has(pin.net)) {
      const port = `external_${pin.number}`;
      lines.push(`    ${port} = new Electrical  # ${oneLine(pin.name)}`);
      nets.set(pin.net, port);
    }
    lines.push(`    ${nets.get(pin.net)} ~ sensor.p${pin.number}`);
  }
  if (strapNames.length) {
    // Convert the selected datasheet row into Addressor's native binary/mixed-radix encoding. A vendor table
    // need not use that same address encoding (e.g. TMP1075 all-GND is 0x48, not the table minimum 0x40).
    // Keep the exported instance scoped to that proven row, tying the actual bus address to its encoded offset.
    const names = [...strapNames].reverse();
    const levels = names.map((name) => selected.straps[name]);
    if (names.length > 5 || levels.some((level) => !BUS_STATES.includes(level))) return null;
    const states = levels.every((level) => POWER_STATES.includes(level)) ? POWER_STATES : BUS_STATES;
    const offset = levels.reduce((acc, level, i) => acc + states.indexOf(level) * states.length ** i, 0);
    const base = Math.min(...circuit.datasheet.address_table.map(({ address }) => address));
    if (!Number.isInteger(base) || base < 0 || base > 127) return null;
    const delta = selected.address - (base + offset);
    const translated = delta === 0 ? "addressor.address" : `addressor.address ${delta > 0 ? "+" : "-"} ${Math.abs(delta)}`;
    lines.push(
      "    # Addressor encodes wiring for the selected row only; keep i2c.address fixed to the datasheet value above.",
      `    addressor = new Addressor<address_bits=${names.length}${states.length > 2 ? `, states_per_pin=${states.length}` : ""}>`,
      `    addressor.base = ${hex(base)}`,
      `    addressor.offset = ${offset}`,
      `    addressor.address = ${hex(base + offset)}`,
      `    assert ${translated} is i2c.address`,
    );
    if (states.length > 2) {
      ["power.lv", "power.hv", "i2c.sda.line", "i2c.scl.line"].forEach((net, i) => lines.push(`    addressor.state_options[${i}] ~ ${net}`));
    }
    for (const [i, name] of names.entries()) {
      const pin = pinsByStrap.get(normPin(name));
      const expectedNet = { GND: ground_net, SUPPLY: rail.net, SDA: sda.net, SCL: scl.net, OPEN: null }[levels[i]];
      if (!pin || pin.net !== expectedNet || !pin.net) return null;
      lines.push(`    addressor.address_lines[${i}].line ~ sensor.p${pin.number}  # ${oneLine(name)}`,
        `    addressor.address_lines[${i}].reference ~ power`);
    }
  }
  for (const [index, passive] of circuit.passives.entries()) {
    const from = nets.get(passive.a), to = nets.get(passive.b);
    if (!from || !to || !pos(passive.value)) return null;
    const name = `passive_${index + 1}`;
    const cap = passive.kind === "capacitor";
    lines.push(`    ${name} = new ${cap ? "Capacitor" : "Resistor"}  # ${passive.purpose}; ${passive.origin}`,
      `    ${name}.${cap ? "capacitance" : "resistance"} = ${fmtValue(passive.value, cap ? "F" : "ohm")}`,
      `    ${from} ~> ${name} ~> ${to}`);
  }
  const example = ["module Example:", "    power = new ElectricPower", `    power.voltage = ${rail.voltage}V`, "    i2c = new I2C",
    `    device = new ${moduleName}`, "    power ~ device.power", "    i2c ~ device.i2c", ""].join("\n");
  lines.push("", example);
  const manifest = `requires-atopile: '0.15.9'\n\npaths:\n  src: .\n  layout: ./layouts\n\nbuilds:\n  default:\n    entry: ${device}.ato:${moduleName}\n  example:\n    entry: ${device}.ato:Example\n`;
  const readme = [
    `# ${circuit.mpn} — FirstAck atopile draft`, "", `Based on ${oneLine(circuit.source_url)} (${oneLine(spec.datasheet_revision ?? "revision not recorded")}).`,
    `This driver module uses the stored simulation's ${hex(selected.address)} circuit. It does not support changing to another address without reviewing the datasheet's strap table.`,
    "A pass means firmware and wiring agree with the datasheet in simulation. The package does not select footprints or a routed PCB and is not fabrication output.", "",
    "## Usage", "", `From a file in this directory, import the module and connect it to your board's power and I2C interfaces:`, "", "```ato",
    `from \"${device}.ato\" import ${moduleName}`, "import ElectricPower, I2C", "", example.trimEnd(), "```", "",
    "Verify voltage, exact part and footprint, pull-up loading and routing for your design. The sample rail is the nominal voltage of the stored draft, not a regulator specification.", "",
    "## Electrical-only check", "", "```sh", "ato build --verbose -j2 --target post-instantiation-design-check --exclude-target default --build example", "```", "",
    "This uses public atopile 0.15.9 and skips the account-gated part picker. It is not a DRC/layout or hardware test.", "",
  ].join("\n");
  const dir = `packages/${name}`;
  const files = { [`${dir}/ato.yaml`]: manifest, [`${dir}/${device}.ato`]: lines.join("\n"), [`${dir}/README.md`]: readme };
  if (dir === receipt.artifact_root && Object.entries(receipt.sha256).every(([file, digest]) =>
    createHash("sha256").update(files[`${dir}/${file}`] ?? "").digest("hex") === digest)) {
    files[`${dir}/check-receipt.json`] = `${JSON.stringify(receipt, null, 2)}\n`;
  }
  return { files };
}

export async function getAtopilePackage(rawMpn: string): Promise<Package | null> {
  const part = loadPart(rawMpn);
  const circuit = part && provenCircuit(part);
  return part?.spec && circuit ? renderAtopilePackage(part.spec, circuit) : null;
}
