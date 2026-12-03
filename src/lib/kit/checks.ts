// Datasheet-consistency checks on a Circuit. Structural: they compare the circuit with what was read from
// the datasheet. They do not prove the circuit works; the first-contact run (bus.ts, kit.ts) is the executable part.
// Ported and extended from spikes/circuit/pipeline.py own_check().
import { hex } from "../driver/spec";
import { describeStraps, fmtValue, selectedRow, strapLevels, I2C_SOURCE, type Circuit } from "./circuit";
import { normPin, type PinFact } from "./facts";
import { figureNote } from "./figure";
import { sanityChecks } from "./sanity";

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

/** I2C-bus specification limits for standard mode (100 kHz, what Wire uses by default). */
export function pullupRange(railV: number): { min_ohm: number; max_ohm: number; basis: string } {
  const min = (railV - 0.4) / 0.003; // the bus must reach VOL 0.4 V at 3 mA sink current
  const max = 1000e-9 / (0.8473 * 100e-12); // rise time 1000 ns on an assumed 100 pF bus
  return { min_ohm: Math.round(min), max_ohm: Math.round(max), basis: `I2C specification, 100 kHz, 100 pF bus assumed (${I2C_SOURCE})` };
}

// Older circuit artifacts may lack the datasheet pin table.
type CircuitWithPinFacts = Circuit & {
  datasheet: { pins?: readonly Pick<PinFact, "role" | "number">[] };
};

export function checkCircuit(circuit: CircuitWithPinFacts, pinFacts = circuit.datasheet.pins): Check[] {
  const checks: Check[] = [];
  const ok = (name: string, pass: boolean, detail: string) => checks.push({ name, pass, detail });
  const pins = circuit.part.pins;
  const rail = circuit.mcu.rail;
  const ground = circuit.mcu.ground_net;
  const byRole = (role: string) => pins.filter((pin) => pin.role === role);
  const sdaPins = byRole("i2c_sda");
  const sclPins = byRole("i2c_scl");

  const numbers = pins.map((pin) => pin.number);
  const disputedPins = circuit.datasheet.disputed.filter((key) => key.startsWith("pin:") || key === "pin_count");
  ok(
    "pin table complete and agreed",
    pins.length > 0 && new Set(numbers).size === numbers.length && sdaPins.length === 1 && sclPins.length === 1 && byRole("supply").length >= 1 && byRole("ground").length >= 1 && !disputedPins.length,
    disputedPins.length
      ? `the two datasheet readings disagree on ${disputedPins.join(", ")}`
      : circuit.datasheet.pin_count === 0
        ? "cannot judge: no pin table was agreed from the datasheet"
        : `${pins.length} pins: ${byRole("supply").length} supply, ${byRole("ground").length} ground, ${sdaPins.length} SDA, ${sclPins.length} SCL`,
  );

  for (const [line, role, partPins] of [["SDA", "i2c_sda", sdaPins], ["SCL", "i2c_scl", sclPins]] as const) {
    const drawn = partPins[0]?.number;
    const expected = pinFacts?.find((pin) => pin.role === role)?.number;
    const name = `${line} pin number matches the datasheet`;
    if (!expected) ok(name, true, `pin numbers not checked: ${line} pin number missing from the datasheet facts`);
    else ok(name, drawn === expected, `${line}: circuit pin ${drawn || "missing"}, datasheet pin ${expected}`);
  }

  const floating = pins.filter((pin) => pin.net === null && !pin.no_connect);
  const essentialOpen = pins.filter((pin) => pin.net === null && ["supply", "ground", "i2c_sda", "i2c_scl"].includes(pin.role));
  ok(
    "every pin connected or explicitly no-connect",
    !floating.length && !essentialOpen.length,
    floating.length || essentialOpen.length
      ? `left open: ${[...new Set([...floating, ...essentialOpen])].map((pin) => `${pin.number} ${pin.name}`).join(", ")}`
      : `${pins.filter((pin) => pin.net === null).length} pin(s) marked no-connect, the rest on a net`,
  );

  const offRail = byRole("supply").filter((pin) => pin.net !== rail.net);
  const offGround = byRole("ground").filter((pin) => pin.net !== ground);
  ok(
    "supply pins on the rail, ground pins on ground",
    !offRail.length && !offGround.length,
    [...offRail.map((pin) => `${pin.name} is on ${pin.net ?? "nothing"}, not ${rail.net}`), ...offGround.map((pin) => `${pin.name} is on ${pin.net ?? "nothing"}, not ${ground}`)].join("; ") || "ok",
  );

  for (const pin of byRole("supply")) {
    const wanted = circuit.datasheet.decoupling.find((cap) => normPin(cap.pin) === normPin(pin.name));
    const caps = circuit.passives.filter((p) => p.kind === "capacitor" && pin.net !== null && [p.a, p.b].includes(pin.net) && [p.a, p.b].includes(ground));
    const name = `supply pin ${pin.name} decoupled as the datasheet says`;
    if (!wanted) ok(name, false, figureNote(circuit.datasheet.figure, pin.name) ?? "no decoupling value for this pin was agreed from the datasheet text (it may be in a figure only); not guessed");
    else if (!caps.length) ok(name, false, `the datasheet asks for ${fmtValue(wanted.farad, "F")} from ${pin.name} to ground; the circuit has no capacitor there`);
    else {
      const total = caps.reduce((sum, cap) => sum + cap.value, 0);
      ok(name, total >= wanted.farad * 0.8 && total <= wanted.farad * 10, `circuit ${caps.map((cap) => `${cap.ref} ${fmtValue(cap.value, "F")}`).join(" + ")}, datasheet ${fmtValue(wanted.farad, "F")}${wanted.source ? `, read from the ${wanted.source}` : ""}`);
    }
  }

  const range = pullupRange(rail.voltage);
  if (circuit.datasheet.pullups_required === null) ok("pull-ups: datasheet says whether the bus is open-drain", false, "the two readings did not agree on whether external pull-ups are needed");
  for (const [line, net] of [["SDA", circuit.mcu.sda.net], ["SCL", circuit.mcu.scl.net]] as const) {
    if (circuit.datasheet.pullups_required === false) continue;
    const resistors = circuit.passives.filter((p) => p.kind === "resistor" && [p.a, p.b].includes(net) && [p.a, p.b].includes(rail.net));
    const name = `pull-up on ${line} present and inside the I2C range`;
    if (!resistors.length) ok(name, false, `${line} is open-drain and has no resistor to ${rail.net}`);
    else {
      const parallel = 1 / resistors.reduce((sum, r) => sum + 1 / r.value, 0);
      ok(name, parallel >= range.min_ohm && parallel <= range.max_ohm, `${fmtValue(parallel, "Ω")} (${resistors.map((r) => r.ref).join(", ")}), allowed ${fmtValue(range.min_ohm, "Ω")} to ${fmtValue(range.max_ohm, "Ω")}: ${range.basis}`);
    }
  }

  const supplies = circuit.datasheet.supply;
  if (!supplies.length) ok("rail voltage inside the supply range", false, "no supply range was agreed from the datasheet");
  for (const supply of supplies) {
    const inside = rail.voltage >= supply.min_v && rail.voltage <= supply.max_v && (supply.abs_max_v === null || rail.voltage < supply.abs_max_v);
    ok(
      `rail voltage inside the supply range of ${supply.pin}`,
      inside,
      `rail ${rail.voltage} V, datasheet ${supply.min_v} to ${supply.max_v} V${supply.abs_max_v !== null ? ` (absolute maximum ${supply.abs_max_v} V)` : ""}`,
    );
  }
  ok("pull-up rail within the ESP32 pin limit", rail.voltage <= circuit.mcu.io_max_v, `SDA/SCL are pulled to ${rail.voltage} V; ESP32 pins take at most ${circuit.mcu.io_max_v} V`);

  for (const [line, mcuNet, partPins] of [["SDA", circuit.mcu.sda, sdaPins], ["SCL", circuit.mcu.scl, sclPins]] as const) {
    const pin = partPins[0];
    const reaches = !!pin && pin.net !== null && pin.net === mcuNet.net;
    const wrong = pins.filter((other) => other.net === mcuNet.net && other !== pin && (other.role === "i2c_sda" || other.role === "i2c_scl"));
    const detail = partPins.length !== 1 ? `cannot judge: ${partPins.length ? "multiple pins claim to be" : "no agreed pin for"} ${line}`
      : reaches ? `net ${mcuNet.net} joins GPIO${mcuNet.gpio} and pin ${pin.number} ${pin.name}`
        : `pin ${pin.number} ${pin.name} is on ${pin.net ?? "nothing"}; GPIO${mcuNet.gpio} is on ${mcuNet.net}${wrong.length ? `, which goes to pin ${wrong[0].name} instead` : ""}`;
    ok(`ESP32 ${line} (GPIO${mcuNet.gpio}) reaches the part's ${line} pin`, partPins.length === 1 && reaches, detail);
  }
  const { sda, scl } = circuit.mcu;
  const shorted = [sda.net, scl.net].filter((net) => net === rail.net || net === ground);
  ok("bus lines are not shorted to a rail or to each other", !shorted.length && sda.net !== scl.net && sda.gpio !== scl.gpio,
    shorted.length ? `a bus line is on ${shorted.join(", ")}`
      : sda.gpio === scl.gpio ? `SDA and SCL both use GPIO${sda.gpio}`
        : `SDA on ${sda.net}, SCL on ${scl.net}`);

  const row = selectedRow(circuit);
  const levels = strapLevels(circuit);
  const unlisted = Object.entries(levels).filter(([, level]) => level === null).map(([pin]) => pin);
  ok(
    "address straps select an address the datasheet lists",
    !!row,
    row
      ? row.source
        ? `${hex(row.address)}: ${row.source}`
        : `${describeStraps(circuit)} -> ${hex(row.address)} (table of ${circuit.datasheet.address_table.length} address(es))`
      : !circuit.datasheet.address_table.length
        ? circuit.datasheet.address_cannot_judge ? `cannot judge: ${circuit.datasheet.address_cannot_judge}` : "no address table was agreed from the datasheet"
        : unlisted.length
          ? `${unlisted.join(", ")} is tied to a net the address table does not mention`
          : `${describeStraps(circuit)} is not a combination in the datasheet's address table`,
  );
  checks.push(...sanityChecks(circuit, pinFacts));
  return checks;
}
