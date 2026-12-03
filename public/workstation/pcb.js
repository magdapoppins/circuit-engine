// pcb.js: netlist, placement and routing for the workstation board.
// Illustrative, not electrically verified: the connections are generated from part families (sensor, MCU, regulator),
// the placement is force-directed, and the routing is a two-layer grid search with vias. Unrouted nets are reported.
(function () {
  const GAP = 0.8;        // clearance around each package (scene units)
  const CELL = 0.2;       // routing grid pitch
  const EDGE = 0.45;      // how far pads reach beyond the body, for the outline
  const MARGIN = 1.2;     // board margin around the parts

  // which net each pad of a family connects to, by pad order (pads beyond the list are not connected)
  const PAD_NETS = {
    mcu: ["3V3", "GND", "SDA", "SCL"],
    sensor: ["3V3", "GND", "SDA", "SCL"],
    reg: ["VIN", "GND", "3V3"],
    passive: ["3V3", "GND"],
  };

  // 1. netlist: the input parts, plus generated pull-ups on the I2C bus and decoupling caps
  function netlist(items, opts) {
    opts = opts || {};
    const parts = items.map(it => ({ mpn: it.mpn, kind: it.kind, nets: (it.nets || PAD_NETS[it.kind] || PAD_NETS.passive).slice(), gen: false }));
    const busUsers = parts.filter(p => p.kind === "sensor" || p.kind === "mcu");
    if (busUsers.length && opts.pullups !== false) for (const bus of ["SDA", "SCL"]) parts.push({ mpn: "RES-0603", kind: "passive", nets: ["3V3", bus], gen: true });
    for (const p of items.map((it, i) => parts[i])) {
      if (p.kind === "sensor" || p.kind === "reg" || p.kind === "mcu") parts.push({ mpn: "CAP-0603", kind: "passive", nets: [p.kind === "reg" ? "VIN" : "3V3", "GND"], gen: true });
    }
    let u = 0, r = 0, c = 0;
    for (const p of parts) p.ref = p.kind === "passive" ? (p.mpn.startsWith("RES") ? "R" + ++r : "C" + ++c) : "U" + ++u;
    const nets = {};
    parts.forEach((p, idx) => p.nets.forEach((net, j) => { if (net) (nets[net] = nets[net] || []).push({ part: idx, pad: j }); }));
    return { parts, nets };
  }

  // 2. placement: attract parts that share nets (GND ignored, 3V3 weak), push apart overlapping footprints
  function place(parts, sizes, nets) {
    const n = parts.length;
    const pos = parts.map((_, i) => { const a = i * 2.39996, R = 2 + Math.sqrt(i) * 3; return { x: Math.cos(a) * R, z: Math.sin(a) * R }; });
    const w = Array.from({ length: n }, () => new Array(n).fill(0));
    for (const net of Object.keys(nets)) {
      if (net === "GND") continue;
      const k = net === "3V3" ? 0.4 : 1;
      const members = [...new Set(nets[net].map(x => x.part))];
      for (const a of members) for (const b of members) if (a !== b) w[a][b] += k;
    }
    const hw = sizes.map(s => (s.L + GAP) / 2), hd = sizes.map(s => (s.W + GAP) / 2);
    const separate = () => {
      let moved = false;
      for (let a = 0; a < n; a++) for (let b = a + 1; b < n; b++) {
        const dx = pos[b].x - pos[a].x, dz = pos[b].z - pos[a].z;
        const ox = hw[a] + hw[b] - Math.abs(dx), oz = hd[a] + hd[b] - Math.abs(dz);
        if (ox > 0 && oz > 0) {
          moved = true;
          if (ox < oz) { const s = Math.sign(dx) || 1; pos[a].x -= s * ox / 2; pos[b].x += s * ox / 2; }
          else { const s = Math.sign(dz) || 1; pos[a].z -= s * oz / 2; pos[b].z += s * oz / 2; }
        }
      }
      return moved;
    };
    for (let it = 0; it < 400; it++) {
      for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) if (a !== b && w[a][b]) {
        pos[a].x += (pos[b].x - pos[a].x) * 0.012 * w[a][b];
        pos[a].z += (pos[b].z - pos[a].z) * 0.012 * w[a][b];
      }
      separate();
      for (const p of pos) { p.x *= 0.997; p.z *= 0.997; }
    }
    for (let k = 0; k < 200 && separate(); k++);
    const cx = pos.reduce((s, p) => s + p.x, 0) / Math.max(n, 1), cz = pos.reduce((s, p) => s + p.z, 0) / Math.max(n, 1);
    for (const p of pos) { p.x -= cx; p.z -= cz; }
    return pos;
  }

  // 3. routing: two layers (top carries the parts and pads, bottom is drawn dimmer), vias join them.
  //    BFS per net on the grid; nets with more than two pins grow a tree. Signal nets first, GND last.
  function route(parts, pos, sizes, nets, padsOf) {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    parts.forEach((_, i) => {
      const s = sizes[i], ext = Math.max(s.L, s.W) / 2 + EDGE;
      minX = Math.min(minX, pos[i].x - ext); maxX = Math.max(maxX, pos[i].x + ext);
      minZ = Math.min(minZ, pos[i].z - ext); maxZ = Math.max(maxZ, pos[i].z + ext);
    });
    const gx0 = minX - 1, gz0 = minZ - 1;
    const nx = Math.ceil((maxX - minX + 2) / CELL) + 1, nz = Math.ceil((maxZ - minZ + 2) / CELL) + 1;
    const N = nx * nz;
    const clampI = (v, m) => Math.min(m - 1, Math.max(0, v));
    const cellOf = (x, z) => clampI(Math.round((x - gx0) / CELL), nx) + clampI(Math.round((z - gz0) / CELL), nz) * nx;
    const worldOf = c => ({ x: gx0 + (c % nx) * CELL, z: gz0 + Math.floor(c / nx) * CELL });

    // package bodies block the top layer only (SMD parts sit on top, the bottom is free)
    const blockedTop = new Uint8Array(N);
    parts.forEach((_, i) => {
      const s = sizes[i];
      for (let ix = 0; ix < nx; ix++) for (let iz = 0; iz < nz; iz++) {
        const wx = gx0 + ix * CELL, wz = gz0 + iz * CELL;
        if (Math.abs(wx - pos[i].x) < s.L / 2 + 0.02 && Math.abs(wz - pos[i].z) < s.W / 2 + 0.02) blockedTop[ix + iz * nx] = 1;
      }
    });
    // owner per layer: index of the net that uses the cell, -1 if free
    // pads of castellated modules and chip ends sit just inside the body outline: open a small area around every pad
    parts.forEach((_, i) => (padsOf[i] || []).forEach(pad => {
      const ix0 = Math.round((pos[i].x + pad.x - gx0) / CELL), iz0 = Math.round((pos[i].z + pad.z - gz0) / CELL);
      for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) {
        const ix = ix0 + dx, iz = iz0 + dz;
        if (ix >= 0 && ix < nx && iz >= 0 && iz < nz) blockedTop[ix + iz * nx] = 0;
      }
    }));
    const owner = [new Int32Array(N).fill(-1), new Int32Array(N).fill(-1)];
    const rank = net => net === "GND" ? 2 : (net === "SDA" || net === "SCL") ? 0 : 1;
    const names = Object.keys(nets).sort((a, b) => rank(a) - rank(b) || nets[a].length - nets[b].length);
    const traces = [], unrouted = [], vias = [];

    const neighbours = c => {
      const x = c % nx, z = Math.floor(c / nx), out = [];
      if (x > 0) out.push(c - 1); if (x < nx - 1) out.push(c + 1);
      if (z > 0) out.push(c - nx); if (z < nz - 1) out.push(c + nx);
      return out;
    };
    // states: layer * N + cell. Goal is a top-layer pad cell. Tree holds states already used by this net.
    function search(tree, goal, ni) {
      if (tree.has(goal)) return [];
      const prev = new Map([[goal, -1]]), queue = [goal];
      const free = (layer, c) => !(layer === 0 && blockedTop[c]) && (owner[layer][c] === -1 || owner[layer][c] === ni);
      for (let qi = 0; qi < queue.length; qi++) {
        const st = queue[qi], layer = st >= N ? 1 : 0, c = st - layer * N;
        if (tree.has(st)) {
          const path = []; for (let k = st; k !== -1; k = prev.get(k)) path.push(k);   // tree state ... goal
          return path;
        }
        const nexts = neighbours(c).map(nb => nb + layer * N);
        if (free(1 - layer, c)) nexts.push(c + (1 - layer) * N);                     // via to the other layer
        for (const nx2 of nexts) {
          const l2 = nx2 >= N ? 1 : 0, c2 = nx2 - l2 * N;
          if (prev.has(nx2) || !free(l2, c2)) continue;
          prev.set(nx2, st); queue.push(nx2);
          if (queue.length > 300000) return null;
        }
      }
      return null;
    }
    function toSegs(states) {
      const segs = [];
      for (let i = 1; i < states.length; i++) {
        const sa = states[i - 1], sb = states[i];
        const la = sa >= N ? 1 : 0, lb = sb >= N ? 1 : 0;
        if (la !== lb) { vias.push(worldOf(sb - lb * N)); continue; }
        const a = worldOf(sa - la * N), b = worldOf(sb - lb * N);
        const dir = b.x - a.x !== 0 ? "x" : "z";
        const last = segs[segs.length - 1];
        if (last && last.dir === dir && last.layer === la) { last.x2 = b.x; last.z2 = b.z; }
        else segs.push({ dir, layer: la, x1: a.x, z1: a.z, x2: b.x, z2: b.z });
      }
      return segs;
    }

    for (let ni = 0; ni < names.length; ni++) {
      const net = names[ni];
      const pins = [];
      for (const p of nets[net]) {
        const pad = padsOf[p.part] && padsOf[p.part][p.pad];
        if (!pad) continue;
        pins.push(cellOf(pos[p.part].x + pad.x, pos[p.part].z + pad.z));   // pins are top-layer states
      }
      const uniq = [...new Set(pins)];
      if (uniq.length < 2) continue;
      const tree = new Set([uniq[0]]); owner[0][uniq[0]] = ni;
      const segs = [];
      let ok = true;
      for (let k = 1; k < uniq.length; k++) {
        const path = search(tree, uniq[k], ni);
        if (!path) { ok = false; break; }
        for (const st of path) {
          const layer = st >= N ? 1 : 0, c = st - layer * N;
          tree.add(st); owner[layer][c] = ni;
        }
        if (path.length > 1) segs.push(...toSegs(path));
      }
      if (!ok) unrouted.push(net);
      if (segs.length) traces.push({ net, segs });
    }

    // shift everything so the board is centred on the origin
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    for (const t of traces) for (const s of t.segs) { s.x1 -= cx; s.x2 -= cx; s.z1 -= cz; s.z2 -= cz; }
    for (const v of vias) { v.x -= cx; v.z -= cz; }
    return {
      pos: pos.map(p => ({ x: p.x - cx, z: p.z - cz })), traces, vias, unrouted,
      bounds: { w: maxX - minX + 2 * MARGIN, d: maxZ - minZ + 2 * MARGIN },
    };
  }

  // full pipeline. items: [{mpn, kind}]; makeGroup(mpn, kind) returns a package group with userData (length, width, pads)
  function layout(items, makeGroup, opts) {
    const { parts, nets } = netlist(items, opts);
    const groups = parts.map(p => makeGroup(p.mpn, p.kind));
    const sizes = groups.map(g => ({ L: g.userData.length, W: g.userData.width }));
    const padsOf = groups.map(g => g.userData.pads);
    const pos = place(parts, sizes, nets);
    const r = route(parts, pos, sizes, nets, padsOf);
    return { parts, nets, groups, sizes, pos: r.pos, traces: r.traces, vias: r.vias, unrouted: r.unrouted, bounds: r.bounds };
  }

  window.PCB = { netlist, place, route, layout, PAD_NETS };
})();
