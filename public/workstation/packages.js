// packages.js: procedural low-poly IC and passive packages for the workstation.
// Original code, no external models. Sizes are APPROXIMATE and illustrative: they are not fabrication data.
// Scene units: S per millimetre; the board uses a single cell size for every part.
(function () {
  const S = 0.22;

  // body: [length (x), height (y), width (z)] in mm. pins: pin count. style: how the leads are drawn.
  // Sizes in mm. Sourced where marked (source list in docs/notes/packages.md); "approx" = not yet checked.
  const SPEC = {
    "SOT-23-5": { body: [2.9, 1.1, 1.6], pins: 5, pitch: 0.95, style: "sot", src: "approx (JEDEC-style)" },
    "SOIC-8":   { body: [4.9, 1.58, 3.91], pins: 8, pitch: 1.27, style: "dual", src: "TI INA219 datasheet table" },
    "WSON-6":   { body: [2.0, 0.75, 2.0], pins: 6, pitch: 0.65, style: "dfn", pad: [1.2, 1.2], src: "TI TMP117 datasheet (2.00 x 2.00); height and pitch third-party" },
    "DFN-4":    { body: [1.5, 0.5, 1.5], pins: 4, pitch: 0.5, style: "dfn", pad: [0.9, 0.9], src: "Sensirion SHT40 product page (1.5 x 1.5 x 0.5)" },
    "LGA-8":    { body: [2.5, 0.93, 2.5], pins: 8, pitch: 0.5, style: "lga", src: "Bosch BME280 datasheet (2.5 x 2.5 x 0.93)" },
    "QFN-16":   { body: [4.0, 0.9, 4.0], pins: 16, pitch: 0.5, style: "quad", pad: [2.1, 2.1], src: "approx" },
    "VSON-14":  { body: [4.0, 1.0, 3.0], pins: 14, pitch: 0.5, style: "dfn", pad: [2.0, 1.5], src: "TI TPS63020 datasheet (VSON-14, 3 x 4 mm; height approx)" },
    "WLCSP-6":  { body: [1.5, 0.6, 1.0], pins: 6, pitch: 0.5, style: "wlcsp", src: "ams AS6212 product page (1.5 x 1.0 x 0.6)" },
    "MODULE":   { body: [18.0, 3.1, 25.5], pins: 0, style: "module", src: "Espressif ESP32-WROOM-32E v1.4 (18.0 x 25.5 x 3.1)" },
    "0603":     { body: [1.6, 0.45, 0.8], pins: 2, style: "chip", src: "standard 0603 chip size, approx" },
  };

  // Which package each known part uses. Only parts with a sourced package are listed as checked.
  const PART_PKG = {
    "TMP117": "WSON-6", "TMP1075": "WSON-6", "OPT4001": "WSON-6",
    "AS6212": "WLCSP-6", "AP2112K-3.3": "SOT-23-5",
    "BME280": "LGA-8", "SHT40": "DFN-4", "SHT31-DIS": "DFN-4", "HDC3020": "DFN-4",
    "ESP32-WROOM-32E": "MODULE",
    "TPS63020": "VSON-14", "MAX98357A": "QFN-16",
    "INA219": "SOIC-8",
    "RES-0603": "0603", "CAP-0603": "0603",
  };

  // Fallback by part family when the MPN is not in the table.
  function pkgFor(mpn, kind) {
    if (PART_PKG[mpn]) return PART_PKG[mpn];
    if (/^ESP|WROOM/.test(mpn) || kind === "mcu") return "MODULE";
    if (kind === "reg") return "QFN-16";
    if (kind === "sensor") return "WSON-6";
    if (kind === "passive") return "0603";
    return "SOIC-8";
  }

  function mats() {
    return {
      epoxy: new THREE.MeshStandardMaterial({ color: 0xe9e6df, roughness: 1, metalness: 0 }),
      ceramic: new THREE.MeshStandardMaterial({ color: 0xd8cfb8, roughness: 0.7, metalness: 0.0 }),
      tin: new THREE.MeshStandardMaterial({ color: 0xc9ccd2, roughness: 0.3, metalness: 0.8 }),
      gold: new THREE.MeshStandardMaterial({ color: 0xd9a441, roughness: 0.35, metalness: 0.9 }),
      lid: new THREE.MeshStandardMaterial({ color: 0x9aa3ad, roughness: 0.35, metalness: 0.6 }),
      pcb: new THREE.MeshStandardMaterial({ color: 0x151515, roughness: 1, metalness: 0 }),
      keepout: new THREE.MeshStandardMaterial({ color: 0x2a2a2a, roughness: 1 }),
      white: new THREE.MeshStandardMaterial({ color: 0x0e0e0e, roughness: 1 }),
    };
  }

  function box(w, h, d, m, x, y, z) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), m);
    mesh.position.set(x || 0, y || 0, z || 0);
    mesh.castShadow = true; mesh.receiveShadow = true;
    return mesh;
  }

  // laser marking on top: a small text plane, transparent background
  function markingPlane(text, w, d, y) {
    const c = document.createElement("canvas"); c.width = 256; c.height = 128;
    const g = c.getContext("2d");
    g.clearRect(0, 0, 256, 128);
    g.fillStyle = "rgba(14,14,14,0.92)"; g.font = "bold 40px ui-monospace, Consolas, monospace";
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(String(text).slice(0, 12), 128, 64);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    const plane = new THREE.Mesh(new THREE.PlaneGeometry(w * 0.8, d * 0.5),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false }));
    plane.rotation.x = -Math.PI / 2; plane.position.set(0, y + 0.004, 0);
    return plane;
  }

  function pinOne(m, bw, bh, bd) {   // small white dot at the top-left corner (pin 1)
    return box(0.12, 0.01, 0.12, m.white, -bw / 2 + 0.22 * S * 2, bh + 0.006, -bd / 2 + 0.22 * S * 2);
  }

  // Leads: each pad is a short flat box that reaches out from the body. Coordinates in scene units.
  function make(mpn, kind) {
    const name = pkgFor(mpn, kind);
    const spec = SPEC[name] || SPEC["SOIC-8"];
    const m = mats();
    const g = new THREE.Group();
    const [L, H, W] = spec.body.map(v => v * S);
    const pitch = (spec.pitch || 0) * S;

    switch (spec.style) {
      case "dual": {   // SOIC-8: four leads per long side
        g.add(box(L, H, W, m.epoxy, 0, H / 2 + 0.02));
        for (let i = 0; i < spec.pins / 2; i++) {
          const x = (i - (spec.pins / 4 - 0.5)) * pitch;
          for (const s of [-1, 1]) g.add(box(pitch * 0.45, 0.05, 0.22, m.tin, x, 0.03, s * (W / 2 + 0.11)));
        }
        break;
      }
      case "sot": {    // SOT-23-5: three leads on one side, two on the other
        g.add(box(L, H, W, m.epoxy, 0, H / 2 + 0.02));
        for (let i = 0; i < 3; i++) g.add(box(0.2, 0.05, 0.28, m.tin, (i - 1) * pitch, 0.03, W / 2 + 0.1));
        for (let i = 0; i < 2; i++) g.add(box(0.2, 0.05, 0.28, m.tin, (i - 0.5) * pitch, 0.03, -W / 2 - 0.1));
        break;
      }
      case "dfn": {    // WSON / DFN: leads only at the two short ends, exposed pad underneath
        g.add(box(L, H, W, m.epoxy, 0, H / 2 + 0.02));
        const per = spec.pins / 2;
        for (let i = 0; i < per; i++) {
          const z = (i - (per - 1) / 2) * pitch;
          for (const s of [-1, 1]) g.add(box(0.14, 0.04, pitch * 0.6, m.tin, s * (L / 2 + 0.03), 0.02, z));
        }
        if (spec.pad) g.add(box(spec.pad[0] * S, 0.03, spec.pad[1] * S, m.gold, 0, 0.015));
        break;
      }
      case "quad": {   // QFN: leads on all four sides, exposed pad underneath
        g.add(box(L, H, W, m.epoxy, 0, H / 2 + 0.02));
        const per = spec.pins / 4;
        for (let i = 0; i < per; i++) {
          const t = (i - (per - 1) / 2) * pitch;
          g.add(box(0.14, 0.04, pitch * 0.6, m.tin, -L / 2 - 0.03, 0.02, t));
          g.add(box(0.14, 0.04, pitch * 0.6, m.tin, L / 2 + 0.03, 0.02, t));
          g.add(box(pitch * 0.6, 0.04, 0.14, m.tin, t, 0.02, -W / 2 - 0.03));
          g.add(box(pitch * 0.6, 0.04, 0.14, m.tin, t, 0.02, W / 2 + 0.03));
        }
        if (spec.pad) g.add(box(spec.pad[0] * S, 0.03, spec.pad[1] * S, m.gold, 0, 0.015));
        break;
      }
      case "lga": {    // BME280-style: metal lid on top, pads hidden underneath
        g.add(box(L, H * 0.85, W, m.lid, 0, H * 0.85 / 2 + 0.02));
        g.add(box(L * 0.92, H * 0.15, W * 0.92, m.epoxy, 0, H * 0.925 + 0.02));
        break;
      }
      case "module": { // ESP32-WROOM style: PCB base, shield can, antenna keep-out, castellated edge pads
        const base = H * 0.32;
        g.add(box(L, base, W, m.pcb, 0, base / 2));
        g.add(box(L * 0.88, H * 0.66, W * 0.62, m.lid, 0, base + H * 0.66 / 2 - 0.02, -W * 0.1));
        g.add(box(L, 0.02, W * 0.28, m.keepout, 0, base + 0.01, W * 0.36));
        for (let i = 0; i < 9; i++) {
          const z = (i - 4) * 1.1 * S;
          g.add(box(0.12, 0.03, 0.2, m.gold, -L / 2 + 0.04, base + 0.02, z - W * 0.1));
          g.add(box(0.12, 0.03, 0.2, m.gold, L / 2 - 0.04, base + 0.02, z - W * 0.1));
        }
        break;
      }
      case "wlcsp": {  // WLCSP: silicon die on top (sensor window), six solder bumps underneath (only the edges show)
        g.add(box(L, H, W, m.epoxy, 0, H / 2 + 0.02));
        g.add(box(L * 0.5, 0.01, W * 0.5, m.lid, 0, H + 0.025));   // sensor window
        for (let i = 0; i < 3; i++) {
          const x = (i - 1) * pitch;
          g.add(box(0.08, 0.03, 0.08, m.gold, x, 0.015, -W / 2 + 0.05));
          g.add(box(0.08, 0.03, 0.08, m.gold, x, 0.015, W / 2 - 0.05));
        }
        break;
      }
      case "chip": {   // 0603 passive: ceramic body, two tin end caps
        g.add(box(L, H, W, m.ceramic, 0, H / 2 + 0.02));
        g.add(box(0.12, H * 0.9, W * 1.02, m.tin, -L / 2 + 0.06, H / 2 + 0.02));
        g.add(box(0.12, H * 0.9, W * 1.02, m.tin, L / 2 - 0.06, H / 2 + 0.02));
        break;
      }
    }

    // marking: the part's name, as small as readable
    if (spec.style !== "chip" && spec.style !== "module") {
      g.add(markingPlane(mpn, L, W, H + 0.02));
      g.add(pinOne(m, L, H, W));
    }
    if (spec.style === "module") g.add(markingPlane("ESP32", L, W * 0.5, base0(H)));

    // pad centres in package coordinates, in pin order (used by the router). Exposed thermal pads are skipped.
    const pads = g.children
      .filter(o => o.isMesh && (o.material === m.tin || o.material === m.gold) && o.position.y < 0.3)
      .filter(o => !(o.material === m.gold && o.geometry.parameters.width > 0.2 && o.geometry.parameters.depth > 0.2))
      .map(o => ({ x: o.position.x, z: o.position.z }));
    if (spec.style === "lga") for (let i = 0; i < 4; i++) for (const s of [-1, 1]) pads.push({ x: s * (L / 2 - 0.1), z: (i - 1.5) * pitch });

    g.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
    g.userData = { pkg: name, approx: true, lengthMm: spec.body[0], heightMm: spec.body[1], widthMm: spec.body[2], pins: spec.pins, height: H + 0.02, length: L, width: W, pads };
    g.userData.materials = m;   // kept so the caller can highlight a part without touching shared materials
    return g;
  }
  function base0(H) { return H * 0.32 + H * 0.66 + 0.02; }

  window.PKG = { make, pkgFor, SPEC, PART_PKG, S };
})();
