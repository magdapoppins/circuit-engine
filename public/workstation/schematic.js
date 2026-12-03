// schematic.js: a clean circuit drawing on the ground, following the layout of the kit screen's CircuitDrawing
// (src/components/kit/CircuitDrawing.tsx). Drawn to a canvas texture on a flat plane. No board slate, no PCB look.
// Net colours are Aapo's tokens (src/app/tokens.css), brightened for the dark blueprint ground.
(function () {
  const VW = 680, VH = 520, SC = 2;          // drawing units and canvas scale
  const RAIL_Y = 40, GND_Y = 494, SDA_Y = 222, SCL_Y = 286;
  const MCU = { x: 14, y: 170, w: 134, h: 166, powerX: 30 };
  const PULLUP_X = [196, 262];
  const TRUNK_X = [304, 334, 364, 394];      // SDA, SCL, ground, rail
  const STRAP_X = 452, STRAP_STEP = 16;
  const IC = { x: 470, y: 96, w: 148, firstPin: 160, lastPin: 440 };
  const CAP_X = 650;
  // v3 nets: 3V3 thick ink, GND dashed ink, SDA steel solid, SCL rose dotted; every net line gets a paper contour so crossings cut
  // power in ink, the bus in one steel tone; the values differ by one step only so line() can still tell thick/dashed/dotted apart
  const COL = { rail: "#0e0e0e", gnd: "#0e0e0d", sda: "#2f6f86", scl: "#2f6f87", ink: "#0e0e0c", dim: "#5c5a56", fault: "#e8430c", box: "#f1efe9", paper: "#f1efe9" };

  const strapLevel = level => (level === "SUPPLY" ? "3V3" : level);
  const hex = a => "0x" + a.toString(16).toUpperCase().padStart(2, "0");
  const value = (v, unit) => (v >= 1e6 ? (v / 1e6) + " M" : v >= 1e3 ? (v / 1e3) + " k" : v >= 1e-9 && v < 1e-6 ? Math.round(v * 1e9) + " n" : v) + unit;

  // Draws one circuit onto a canvas. Returns the canvas.
  function drawCanvas(model) {
    const c = document.createElement("canvas");
    c.width = VW * SC; c.height = VH * SC;
    const g = c.getContext("2d");
    g.scale(SC, SC);
    g.lineCap = "round"; g.lineJoin = "round";

    const rail = model.rail.net, gnd = model.ground;
    const tone = net => (net === rail ? COL.rail : net === gnd ? COL.gnd : net === model.sda.net ? COL.sda : net === model.scl.net ? COL.scl : COL.dim);
    const trunkX = { [model.sda.net]: TRUNK_X[0], [model.scl.net]: TRUNK_X[1], [gnd]: TRUNK_X[2], [rail]: TRUNK_X[3] };
    const homeY = { [model.sda.net]: SDA_Y, [model.scl.net]: SCL_Y, [gnd]: GND_Y, [rail]: RAIL_Y };
    const pitch = Math.max(24, Math.min(46, Math.min(IC.lastPin - IC.firstPin, 230) / Math.max(1, model.pins.length - 1)));   // the chip keeps the 6-pin height so the address lines clear the ground rail
    const pinY = i => IC.firstPin + i * pitch;
    const icH = pinY(model.pins.length - 1) + 30 - IC.y;
    const strapPins = model.pins.filter(p => p.role === "address" && (p.net === rail || p.net === gnd));
    const strapCol = name => STRAP_X - strapPins.findIndex(p => p.name === name) * STRAP_STEP;
    const flipped = model.straps.filter(s => s.level !== "GND" && s.level !== "")
      .map(s => s.pin);
    const swapped = model.mutate === "swap-bus";

    const line = (x1, y1, x2, y2, color, width) => {
      let w = width || 3, dash = [];
      if (color === COL.rail && w >= 3) w = 5;                 // supply: thick
      if (color === COL.gnd) dash = [10, 6];                   // ground: dashed
      if (color === COL.scl) dash = [1, 6];                    // SCL: dotted
      if (w >= 3) { g.setLineDash([]); g.strokeStyle = COL.paper; g.lineWidth = w + 6; g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); }   // contour: the later line cuts the earlier
      g.setLineDash(dash); g.strokeStyle = color; g.lineWidth = w; g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); g.setLineDash([]);
    };
    const dot = (x, y, color, r) => { g.fillStyle = color; g.beginPath(); g.arc(x, y, r || 5, 0, Math.PI * 2); g.fill(); };
    const text = (t, x, y, opts) => {
      g.fillStyle = (opts && opts.color) || COL.ink;
      g.font = (opts && opts.bold ? "700 " : "400 ") + ((opts && opts.size) || 19) + "px ui-monospace, Consolas, monospace";
      g.textAlign = (opts && opts.align) || "left"; g.textBaseline = "alphabetic";
      g.fillText(t, x, y);
    };

    // rails
    line(MCU.powerX, RAIL_Y, VW - 14, RAIL_Y, COL.rail, 4);
    text(`${rail} · ${model.rail.voltage} V`, MCU.powerX + 8, RAIL_Y - 12, { bold: true, color: COL.rail });
    line(MCU.powerX, GND_Y, VW - 14, GND_Y, COL.gnd, 4);
    text(gnd, MCU.powerX + 8, GND_Y - 10, { bold: true, color: COL.gnd });

    // ESP32 box
    g.fillStyle = COL.box; g.strokeStyle = COL.ink; g.lineWidth = 2;
    g.beginPath(); g.roundRect(MCU.x, MCU.y, MCU.w, MCU.h, 6); g.fill(); g.stroke();
    text("ESP32", MCU.x + MCU.w / 2, MCU.y + 30, { bold: true, size: 23, align: "center" });
    text(`GPIO${model.sda.gpio} SDA`, MCU.x + MCU.w - 8, SDA_Y + 6, { align: "right", color: COL.sda });
    text(`GPIO${model.scl.gpio} SCL`, MCU.x + MCU.w - 8, SCL_Y + 6, { align: "right", color: COL.scl });
    line(MCU.x + MCU.w, SDA_Y, TRUNK_X[0], SDA_Y, swapped ? COL.fault : COL.sda);
    line(MCU.x + MCU.w, SCL_Y, TRUNK_X[1], SCL_Y, swapped ? COL.fault : COL.scl);
    line(MCU.powerX, MCU.y, MCU.powerX, RAIL_Y, COL.rail);
    line(MCU.powerX, MCU.y + MCU.h, MCU.powerX, GND_Y, COL.gnd);

    // pull-ups
    const pullups = [model.sda.net, model.scl.net].map((net, i) => ({ net, x: PULLUP_X[i], y: homeY[net],
      part: model.passives.find(p => p.purpose === "pullup" && (p.a === net || p.b === net)) }));
    for (const [i, { net, x, y, part }] of pullups.entries()) {
      if (part) {
        line(x, RAIL_Y, x, 74, COL.ink, 2);
        g.strokeStyle = COL.ink; g.lineWidth = 2; g.strokeRect(x - 9, 74, 18, 58);
        line(x, 132, x, y, COL.ink, 2);
        dot(x, RAIL_Y, COL.rail); dot(x, y, tone(net));
        text(part.ref, i === 0 ? x - 16 : x + 16, 98, { bold: true, align: i === 0 ? "right" : "left" });
        text(value(part.value, "Ω"), i === 0 ? x - 16 : x + 16, 122, { color: COL.dim, align: i === 0 ? "right" : "left" });
      } else {
        line(x - 18, 82, x + 18, 124, COL.fault, 6); line(x + 18, 82, x - 18, 124, COL.fault, 6);
      }
    }

    // trunks and pins
    for (const [net, x] of Object.entries(trunkX)) {
      const ys = model.pins.map((p, i) => ({ p, y: pinY(i) })).filter(({ p }) => p.net === net && !strapPins.includes(p)).map(({ y }) => y);
      if (!ys.length) continue;
      line(x, Math.min(homeY[net], ...ys), x, Math.max(homeY[net], ...ys), tone(net));
      if (net === rail || net === gnd) dot(x, homeY[net], tone(net));
    }
    model.pins.forEach((p, i) => {
      if (strapPins.includes(p) || p.net === null || !(p.net in trunkX)) return;
      const wrong = swapped && (p.role === "i2c_sda" || p.role === "i2c_scl");
      const y = pinY(i);
      line(IC.x, y, trunkX[p.net], y, wrong ? COL.fault : tone(p.net));
      dot(trunkX[p.net], y, wrong ? COL.fault : tone(p.net), wrong ? 6 : 4);
    });

    // address straps: one wire each to the rail or ground it selects
    for (const p of strapPins) {
      const x = strapCol(p.name), y = pinY(model.pins.indexOf(p)), end = homeY[p.net];
      const bad = flipped.includes(p.name);
      const color = bad ? COL.fault : tone(p.net);
      g.strokeStyle = color; g.lineWidth = bad ? 6 : 3; g.setLineDash(!bad && color === COL.gnd ? [10, 6] : []); g.beginPath(); g.moveTo(IC.x, y); g.lineTo(x, y); g.lineTo(x, end); g.stroke(); g.setLineDash([]);
      dot(x, end, color, bad ? 7 : 5);
    }

    // decoupling, right of the part
    const cap = model.passives.find(p => p.purpose === "decoupling");
    if (cap) {
      line(CAP_X, RAIL_Y, CAP_X, 72, COL.ink, 2);
      line(CAP_X - 14, 72, CAP_X + 14, 72, COL.ink, 3); line(CAP_X - 14, 84, CAP_X + 14, 84, COL.ink, 3);
      line(CAP_X, 84, CAP_X, GND_Y, COL.ink, 2);
      dot(CAP_X, RAIL_Y, COL.rail); dot(CAP_X, GND_Y, COL.gnd);
      text(cap.ref, CAP_X - 22, 66, { bold: true, align: "right" });
      text(value(cap.value, "F"), CAP_X - 22, 88, { color: COL.dim, align: "right" });
    }

    // the part: pins with numbers and names
    g.fillStyle = "#f1efe9"; g.strokeStyle = COL.ink; g.lineWidth = 2;
    g.beginPath(); g.roundRect(IC.x, IC.y, IC.w, icH, 6); g.fill(); g.stroke();
    text(model.illustrative ? "SAMPLE" : model.mpn, IC.x + IC.w / 2, IC.y + 32, { bold: true, size: 23, align: "center" });
    model.pins.forEach((p, i) => {
      const bad = flipped.includes(p.name) || (swapped && (p.role === "i2c_sda" || p.role === "i2c_scl"));
      const open = p.net === null || !(p.net in trunkX);
      text(`${p.number} ${p.name}${open ? (p.net === null ? " · nc" : " · out") : ""}`, IC.x + 10, pinY(i) + 6,
        { bold: bad || p.role === "address", color: bad ? COL.fault : open ? COL.dim : COL.ink });
    });
    // what the straps select
    const high = model.straps.filter(s => s.level !== "GND"), strapText = model.straps.length > 1   // several straps: name only the ones off ground
      ? (high.length ? high.map(s => `${s.pin} → ${strapLevel(s.level)}`).join(", ") : model.straps.map(s => s.pin).join("/") + " → GND")
      : model.straps.map(s => `${s.pin} → ${strapLevel(s.level)}`).join(", ");
    if (model.illustrative) text("illustrative sample, not this run · the result is in the panel", IC.x, IC.y + icH + 30, { color: COL.dim });
    else text(`address ${model.address != null ? hex(model.address) : "unknown"} · ${strapText}`, IC.x, IC.y + icH + 30, { color: flipped.length ? COL.fault : COL.dim });
    if (flipped.length && !model.illustrative) text(`firmware calls ${hex(model.firmware.address)}`, IC.x, IC.y + icH + 54, { color: COL.fault, bold: true });
    return c;
  }

  // A flat plane on the table with the drawing on it. Returns the mesh (caller adds it to the scene).
  function make(THREE, model) {
    const canvas = drawCanvas(model);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const scale = 14 / VW;                      // scene units per drawing unit
    const mesh = new THREE.Mesh(new THREE.PlaneGeometry(VW * scale, VH * scale),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(0, 0.03, 0);             // PlaneGeometry is already centred on the origin
    mesh.renderOrder = 2;
    return mesh;
  }

  // Drawing-unit geometry, shared with the label and focus code: where the part box and its pins sit.
  function layout(model) {
    const pitch = Math.max(24, Math.min(46, Math.min(IC.lastPin - IC.firstPin, 230) / Math.max(1, model.pins.length - 1)));   // the chip keeps the 6-pin height so the address lines clear the ground rail
    const pinY = i => IC.firstPin + i * pitch;
    const icH = pinY(model.pins.length - 1) + 30 - IC.y;
    return { box: { x: IC.x, y: IC.y, w: IC.w, h: icH }, pinY, pitch };
  }
  // Points on the drawing (drawing units) that the floating labels attach to.
  function anchors(model) {
    const L = layout(model);
    const idx = role => model.pins.findIndex(p => p.role === role);
    const at = i => (i >= 0 ? { x: IC.x, y: L.pinY(i) } : null);
    return {
      supply: at(idx("supply")),
      address: at(idx("address")),
      sda: at(idx("i2c_sda")),
      scl: at(idx("i2c_scl")),
      body: { x: IC.x + IC.w / 2, y: IC.y + 60 },
      pullupSda: { x: PULLUP_X[0], y: 98 },
      pullupScl: { x: PULLUP_X[1], y: 98 },
      decoupling: { x: CAP_X, y: 96 },
    };
  }
  // Drawing units -> world units on the plane (matches make()).
  const toWorld = (x, y) => {
    const scale = 14 / VW, W = VW * scale, H = VH * scale;
    return { x: x / VW * W - W / 2, z: y / VH * H - H / 2 };
  };
  // Geometry for the PCB-like view: the same layout as the drawing, as parts (with footprint boxes) and copper traces
  // (polylines in drawing units). Mirrors drawCanvas so both views agree on where things are.
  function geometry(model, mutate) {
    const rail = model.rail.net, gnd = model.ground;
    const trunkX = { [model.sda.net]: TRUNK_X[0], [model.scl.net]: TRUNK_X[1], [gnd]: TRUNK_X[2], [rail]: TRUNK_X[3] };
    const homeY = { [model.sda.net]: SDA_Y, [model.scl.net]: SCL_Y, [gnd]: GND_Y, [rail]: RAIL_Y };
    const L = layout(model), pinY = L.pinY;
    const strapPins = model.pins.filter(p => p.role === "address" && (p.net === rail || p.net === gnd));
    const strapCol = name => STRAP_X - strapPins.findIndex(p => p.name === name) * STRAP_STEP;
    const flipped = model.straps.filter(s => s.level !== "GND" && s.level !== "").map(s => s.pin);
    const swapped = model.mutate === "swap-bus";
    const traces = [];
    const trace = (pts, net, fault) => traces.push({ pts, net, fault: !!fault });

    trace([[MCU.powerX, RAIL_Y], [VW - 14, RAIL_Y]], rail);
    trace([[MCU.powerX, GND_Y], [VW - 14, GND_Y]], gnd);
    trace([[MCU.powerX, MCU.y], [MCU.powerX, RAIL_Y]], rail);
    trace([[MCU.powerX, MCU.y + MCU.h], [MCU.powerX, GND_Y]], gnd);
    trace([[MCU.x + MCU.w, SDA_Y], [TRUNK_X[0], SDA_Y]], model.sda.net, swapped);
    trace([[MCU.x + MCU.w, SCL_Y], [TRUNK_X[1], SCL_Y]], model.scl.net, swapped);

    const parts = [
      { ref: "U1", mpn: "ESP32", kind: "mcu", x: MCU.x + MCU.w / 2, y: MCU.y + MCU.h / 2, w: MCU.w, h: MCU.h, pkg: "MODULE" },
      { ref: model.mpn, mpn: model.mpn, kind: "sensor", x: IC.x + IC.w / 2, y: L.box.y + L.box.h / 2, w: IC.w, h: L.box.h, pkg: null },
    ];

    [model.sda.net, model.scl.net].forEach((net, i) => {
      const x = PULLUP_X[i], y = homeY[net];
      const part = model.passives.find(p => p.purpose === "pullup" && (p.a === net || p.b === net));
      if (part) {
        trace([[x, RAIL_Y], [x, 74]], rail);
        trace([[x, 132], [x, y]], net);
        parts.push({ ref: part.ref, mpn: "RES-0603", kind: "passive", x, y: 103, w: 18, h: 58, pkg: "0603" });
      } else {
        trace([[x - 18, 82], [x + 18, 124]], net, true);
        trace([[x + 18, 82], [x - 18, 124]], net, true);
      }
    });

    for (const [net, x] of Object.entries(trunkX)) {
      const ys = model.pins.map((p, i) => ({ p, y: pinY(i) })).filter(({ p }) => p.net === net && !strapPins.includes(p)).map(({ y }) => y);
      if (ys.length) trace([[x, Math.min(homeY[net], ...ys)], [x, Math.max(homeY[net], ...ys)]], net);
    }
    model.pins.forEach((p, i) => {
      if (strapPins.includes(p) || p.net === null || !(p.net in trunkX)) return;
      const wrong = swapped && (p.role === "i2c_sda" || p.role === "i2c_scl");
      trace([[IC.x, pinY(i)], [trunkX[p.net], pinY(i)]], p.net, wrong);
    });
    for (const p of strapPins) {
      const x = strapCol(p.name), y = pinY(model.pins.indexOf(p)), end = homeY[p.net];
      trace([[IC.x, y], [x, y], [x, end]], p.net, flipped.includes(p.name));
    }
    const cap = model.passives.find(p => p.purpose === "decoupling");
    if (cap) {
      trace([[CAP_X, RAIL_Y], [CAP_X, 72]], rail);
      trace([[CAP_X, 84], [CAP_X, GND_Y]], gnd);
      parts.push({ ref: cap.ref, mpn: "CAP-0603", kind: "passive", x: CAP_X, y: 78, w: 28, h: 28, pkg: "0603" });
    }
    return { parts, traces, bounds: { w: VW, h: VH }, toWorld, colour: COL };
  }

  const K = { MCU, IC, SDA_Y, SCL_Y, RAIL_Y, GND_Y, CAP_X, PULLUP_X };
  window.SCHEM = { make, drawCanvas, layout, anchors, toWorld, geometry, COL, VW, VH, K };
})();
