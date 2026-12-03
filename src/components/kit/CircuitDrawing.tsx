// The circuit as run, drawn large enough to read from the back of a room: viewBox 680 x 520, no text under
// --fs-circuit. Drawn from the circuit JSON the API returns (the API's own SVG is made for a report page and
// its text is too small on this screen). Colours and type: tokens.css (--c-*, --fs-circuit*).
import type { CircuitModel } from "@/lib/ui/kitTypes";
import { circuitFaults, hexAddress, passiveValue } from "@/lib/ui/view";

const W = 680;
const H = 520;
const RAIL_Y = 40;
const GND_Y = 494;
const MCU = { x: 14, y: 170, w: 134, h: 166, powerX: 30 };
const SDA_Y = 222;
const SCL_Y = 286;
const PULLUP_X = [196, 262];
const TRUNK_X = [304, 334, 364, 394]; // SDA, SCL, ground, rail
const STRAP_X = 452;
const STRAP_STEP = 16;
const IC = { x: 470, y: 96, w: 148, firstPin: 160, lastPin: 440 };
const CAP_X = 650;

const strapLevel = (level: string) => (level === "SUPPLY" ? "3V3" : level);

export function CircuitDrawing({ model }: { model: CircuitModel }) {
  const faults = circuitFaults(model);
  const rail = model.rail.net;
  const tone = (net: string | null) => (net === rail ? "rail" : net === model.ground ? "gnd" : net === model.sda.net ? "sda" : net === model.scl.net ? "scl" : "dim");
  const trunkX: Record<string, number> = { [model.sda.net]: TRUNK_X[0], [model.scl.net]: TRUNK_X[1], [model.ground]: TRUNK_X[2], [rail]: TRUNK_X[3] };
  const homeY: Record<string, number> = { [model.sda.net]: SDA_Y, [model.scl.net]: SCL_Y, [model.ground]: GND_Y, [rail]: RAIL_Y };
  const pitch = Math.max(24, Math.min(46, (IC.lastPin - IC.firstPin) / Math.max(1, model.pins.length - 1)));
  const pinY = (index: number) => IC.firstPin + index * pitch;
  const icH = pinY(model.pins.length - 1) + 30 - IC.y;

  // An address pin tied to a rail gets its own wire to that rail, so a flipped strap is one visible line.
  const strapPins = model.pins.filter((p) => p.role === "address" && (p.net === rail || p.net === model.ground));
  const strapColumn = (name: string) => STRAP_X - strapPins.findIndex((p) => p.name === name) * STRAP_STEP;
  const onTrunk = model.pins.map((pin, index) => ({ pin, y: pinY(index) })).filter(({ pin }) => pin.net !== null && pin.net in trunkX && !strapPins.includes(pin));
  const pullups = [model.sda.net, model.scl.net].map((net, index) => ({ net, x: PULLUP_X[index], y: homeY[net], part: model.passives.find((p) => p.purpose === "pullup" && (p.a === net || p.b === net)) }));
  const caps = model.passives.filter((p) => p.purpose === "decoupling");
  const swappedRole = (role: string) => faults.swapped && (role === "i2c_sda" || role === "i2c_scl");
  const address = model.address !== null ? hexAddress(model.address) : "no listed address";
  const strapText = model.straps.map((s) => `${s.pin} → ${strapLevel(s.level)}`).join(", ");
  const bad = faults.note !== null;

  return (
    <svg className="circuit-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`Circuit of ${model.mpn} on an ESP32 as run${faults.note ? `: ${faults.note}` : ""}`}>
      {/* rails */}
      <line className="cw cw-rail s-rail" x1={MCU.powerX} y1={RAIL_Y} x2={W - 14} y2={RAIL_Y} />
      <text className="ct ct-b f-rail" x={MCU.powerX + 8} y={RAIL_Y - 12}>{`${rail} · ${model.rail.voltage} V`}</text>
      <line className="cw cw-rail s-gnd" x1={MCU.powerX} y1={GND_Y} x2={W - 14} y2={GND_Y} />
      <text className="ct ct-b f-gnd" x={MCU.powerX + 8} y={GND_Y - 10}>GND</text>

      {/* ESP32 */}
      <line className="cw s-rail" x1={MCU.powerX} y1={MCU.y} x2={MCU.powerX} y2={RAIL_Y} />
      <line className="cw s-gnd" x1={MCU.powerX} y1={MCU.y + MCU.h} x2={MCU.powerX} y2={GND_Y} />
      <rect className="cbox cbox-mcu" x={MCU.x} y={MCU.y} width={MCU.w} height={MCU.h} rx={6} />
      <text className="ct ct-title" x={MCU.x + MCU.w / 2} y={MCU.y + 30} textAnchor="middle">ESP32</text>
      <text className="ct f-sda" x={MCU.x + MCU.w - 8} y={SDA_Y + 6} textAnchor="end">{`GPIO${model.sda.gpio} SDA`}</text>
      <text className="ct f-scl" x={MCU.x + MCU.w - 8} y={SCL_Y + 6} textAnchor="end">{`GPIO${model.scl.gpio} SCL`}</text>
      <line className="cw s-sda" x1={MCU.x + MCU.w} y1={SDA_Y} x2={TRUNK_X[0]} y2={SDA_Y} />
      <line className="cw s-scl" x1={MCU.x + MCU.w} y1={SCL_Y} x2={TRUNK_X[1]} y2={SCL_Y} />

      {/* pull-ups: from the rail down to their line */}
      {pullups.map(({ net, x, y, part }, index) =>
        part ? (
          <g key={net}>
            <line className="cw cw-thin s-ink" x1={x} y1={RAIL_Y} x2={x} y2={74} />
            <rect className="cres" x={x - 9} y={74} width={18} height={58} />
            <line className="cw cw-thin s-ink" x1={x} y1={132} x2={x} y2={y} />
            <circle className="cdot f-rail" cx={x} cy={RAIL_Y} r={5} />
            <circle className={`cdot f-${tone(net)}`} cx={x} cy={y} r={5} />
            <text className="ct ct-b" x={index === 0 ? x - 16 : x + 16} y={98} textAnchor={index === 0 ? "end" : "start"}>{part.ref}</text>
            <text className="ct f-dim" x={index === 0 ? x - 16 : x + 16} y={122} textAnchor={index === 0 ? "end" : "start"}>{passiveValue(part.value, "Ω")}</text>
          </g>
        ) : (
          <g key={net} className="cfault">
            <rect className="cres cres-gone" x={x - 9} y={74} width={18} height={58} />
            <line className="cw cw-fault s-fault" x1={x - 18} y1={82} x2={x + 18} y2={124} />
            <line className="cw cw-fault s-fault" x1={x + 18} y1={82} x2={x - 18} y2={124} />
          </g>
        ),
      )}

      {/* net trunks left of the part, and each pin wired to its trunk */}
      {Object.entries(trunkX).map(([net, x]) => {
        const ys = onTrunk.filter(({ pin }) => pin.net === net).map(({ y }) => y);
        if (!ys.length) return null;
        return (
          <g key={net}>
            <line className={`cw s-${tone(net)}`} x1={x} y1={Math.min(homeY[net], ...ys)} x2={x} y2={Math.max(homeY[net], ...ys)} />
            {net === rail || net === model.ground ? <circle className={`cdot f-${tone(net)}`} cx={x} cy={homeY[net]} r={5} /> : null}
          </g>
        );
      })}
      {onTrunk.map(({ pin, y }) => {
        const wrong = swappedRole(pin.role);
        return (
          <g key={pin.number + pin.name} className={wrong ? "cfault" : undefined}>
            <line className={wrong ? "cw cw-fault s-fault" : `cw s-${tone(pin.net)}`} x1={IC.x} y1={y} x2={trunkX[pin.net!]} y2={y} />
            <circle className={`cdot f-${wrong ? "fault" : tone(pin.net)}`} cx={trunkX[pin.net!]} cy={y} r={wrong ? 6 : 4} />
          </g>
        );
      })}

      {/* address straps: one wire each, to the rail the strap selects */}
      {strapPins.map((pin) => {
        const x = strapColumn(pin.name);
        const y = pinY(model.pins.indexOf(pin));
        const flipped = faults.straps.includes(pin.name);
        const end = homeY[pin.net!];
        return (
          <g key={pin.name} className={flipped ? "cfault" : undefined}>
            <polyline className={flipped ? "cw cw-fault s-fault" : `cw s-${tone(pin.net)}`} points={`${IC.x},${y} ${x},${y} ${x},${end}`} />
            <circle className={`cdot f-${flipped ? "fault" : tone(pin.net)}`} cx={x} cy={end} r={flipped ? 7 : 5} />
            {/* the flipped strap keeps pulsing: this is the one thing that changed */}
            {flipped ? <circle className="cring" cx={x} cy={y} r={20} /> : null}
            {flipped ? <circle className="cring" cx={x} cy={end} r={16} /> : null}
          </g>
        );
      })}

      {/* decoupling, right of the part */}
      {caps.slice(0, 1).map((cap) => (
        <g key={cap.ref}>
          <line className="cw cw-thin s-ink" x1={CAP_X} y1={RAIL_Y} x2={CAP_X} y2={72} />
          <line className="cw s-ink" x1={CAP_X - 14} y1={72} x2={CAP_X + 14} y2={72} />
          <line className="cw s-ink" x1={CAP_X - 14} y1={84} x2={CAP_X + 14} y2={84} />
          <line className="cw cw-thin s-ink" x1={CAP_X} y1={84} x2={CAP_X} y2={GND_Y} />
          <circle className="cdot f-rail" cx={CAP_X} cy={RAIL_Y} r={5} />
          <circle className="cdot f-gnd" cx={CAP_X} cy={GND_Y} r={5} />
          <text className="ct" x={CAP_X - 22} y={84} textAnchor="end">
            <tspan className="ct-b">{caps.map((c) => c.ref).join(", ")}</tspan>
            <tspan className="f-dim">{` ${passiveValue(cap.value, "F")}`}</tspan>
          </text>
        </g>
      ))}

      {/* the part: every pin with its number and name */}
      <rect className="cbox cbox-ic" x={IC.x} y={IC.y} width={IC.w} height={icH} rx={6} />
      <text className="ct ct-title" x={IC.x + IC.w / 2} y={IC.y + 32} textAnchor="middle">{model.mpn}</text>
      {model.pins.map((pin, index) => {
        const wrong = faults.straps.includes(pin.name) || swappedRole(pin.role);
        const open = pin.net === null || !(pin.net in trunkX);
        return (
          <text key={pin.number + pin.name} className={`ct ${wrong ? "ct-b f-fault" : pin.role === "address" ? "ct-b" : open ? "f-dim" : ""}`} x={IC.x + 10} y={pinY(index) + 6}>
            {`${pin.number} ${pin.name}${open ? (pin.net === null ? " · nc" : " · out") : ""}`}
          </text>
        );
      })}

      {/* what the straps select, and what is wrong */}
      <g className={bad ? "cnote cnote-fault" : "cnote"}>
        {faults.straps.length && model.firmware && model.address !== null ? (
          <>
            <rect className="ctag" x={24} y={346} width={258} height={58} rx={8} />
            <text className="ct ctag-text" x={153} y={388} textAnchor="middle">{`${hexAddress(model.firmware.address)} → ${address}`}</text>
            <text className="ct ct-b f-fault" x={28} y={428}>{`sketch calls ${hexAddress(model.firmware.address)}`}</text>
            <text className="ct ct-b f-fault" x={28} y={452}>{`${strapText}: part is at ${address}`}</text>
          </>
        ) : faults.straps.length || !bad ? (
          <>
            {strapText ? <text className="ct ct-note" x={50} y={388}>{strapText}</text> : null}
            <text className="ct ct-note" x={50} y={418}>{`answers at ${address}`}</text>
            {model.firmware ? <text className={`ct ${bad ? "ct-b f-fault" : "f-dim"}`} x={50} y={446}>{`sketch calls ${hexAddress(model.firmware.address)}`}</text> : null}
          </>
        ) : faults.swapped ? (
          <>
            <text className="ct ct-note" x={50} y={388}>SDA / SCL swapped</text>
            <text className="ct ct-b f-fault" x={50} y={418}>at the part</text>
          </>
        ) : faults.noPullup.length ? (
          <>
            <text className="ct ct-note" x={50} y={388}>pull-ups removed</text>
            <text className="ct ct-b f-fault" x={50} y={418}>{`${faults.noPullup.join(", ")} never go high`}</text>
          </>
        ) : null}
      </g>
    </svg>
  );
}
