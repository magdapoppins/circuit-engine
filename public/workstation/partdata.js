// partdata.js: the data the workstation shows for a part. Plain data, no network.
// RECORDED SAMPLE: the TMP117 values below are copied from docs/driver-results/run1/TMP117/spec.json and the
// circuit shape from src/lib/ui/mockCircuit.ts (the same shape the kit screen draws). Labelled as a sample on screen.
(function () {
  const RECORDED_TMP117 = {
    mpn: "TMP117",
    manufacturer: "Texas Instruments",
    datasheet_url: "https://ti.com/lit/ds/symlink/tmp117.pdf",
    datasheet_revision: "SNOSD82D, June 2018, revised September 2022",
    fetched_at: "2026-12-03 08:31 UTC",
    bus: "I2C",
    i2c_addresses: [0x48, 0x49, 0x4A, 0x4B],
    supply: { min_v: 1.7, max_v: 5.5 },
    timings: { power_up_ms: 1.5, conversion_time_ms: 15.5 },
    measurements: [{ quantity: "temperature", unit: "°C" }],
    worked_examples: 11,
    source: "recorded sample",
  };

  // The circuit the kit draws for TMP117 on an ESP32 (same shape as CircuitModel in src/lib/ui/kitTypes.ts).
  const TEMPLATE_PARTS = new Set(["TMP117", "TMP1075"]);
  function circuitFor(mpn, mutate) {
    const flipped = mutate === "flip-strap";
    const swapped = mutate === "swap-bus";
    return {
      mpn: mpn || "TMP117",
      // TMP117 and TMP1075 are drawn with their own pins and straps; any other part is only an illustration
      illustrative: !TEMPLATE_PARTS.has(String(mpn || "TMP117").toUpperCase()),
      pins: String(mpn || "").toUpperCase() === "TMP1075" ? [
        // TMP1075 (D/DGK, 8 pins), as in the stored kit circuit: A2, A1, A0 select 0x48..0x4F
        { number: "1", name: "SDA", role: "i2c_sda", net: swapped ? "SCL" : "SDA" },
        { number: "2", name: "SCL", role: "i2c_scl", net: swapped ? "SDA" : "SCL" },
        { number: "3", name: "ALERT", role: "other", net: null },
        { number: "4", name: "GND", role: "ground", net: "GND" },
        { number: "5", name: "A2", role: "address", net: "GND" },
        { number: "6", name: "A1", role: "address", net: "GND" },
        { number: "7", name: "A0", role: "address", net: flipped ? "3V3" : "GND" },
        { number: "8", name: "V+", role: "supply", net: "3V3" },
      ] : [
        { number: "1", name: "SCL", role: "i2c_scl", net: swapped ? "SDA" : "SCL" },
        { number: "2", name: "GND", role: "ground", net: "GND" },
        { number: "3", name: "ALERT", role: "other", net: null },
        { number: "4", name: "ADD0", role: "address", net: flipped ? "3V3" : "GND" },
        { number: "5", name: "V+", role: "supply", net: "3V3" },
        { number: "6", name: "SDA", role: "i2c_sda", net: swapped ? "SCL" : "SDA" },
      ],
      passives: [
        ...(mutate === "no-pullups" ? [] : [
          { ref: "R1", purpose: "pullup", value: 4700, a: "3V3", b: "SDA" },
          { ref: "R2", purpose: "pullup", value: 4700, a: "3V3", b: "SCL" },
        ]),
        { ref: "C1", purpose: "decoupling", value: 1e-7, a: "3V3", b: "GND" },
      ],
      rail: { net: "3V3", voltage: 3.3 },
      ground: "GND",
      sda: { gpio: 21, net: "SDA" },
      scl: { gpio: 22, net: "SCL" },
      straps: String(mpn || "").toUpperCase() === "TMP1075"
        ? [{ pin: "A2", level: "GND" }, { pin: "A1", level: "GND" }, { pin: "A0", level: flipped ? "SUPPLY" : "GND" }]
        : [{ pin: "ADD0", level: flipped ? "SUPPLY" : "GND" }],
      address: flipped ? 0x49 : 0x48,
      firmware: { address: 0x48, straps: { ADD0: "GND" } },
      mutate: mutate || null,
    };
  }

  window.PARTDATA = {
    recorded: function (mpn) { return mpn && mpn !== "TMP117" ? null : RECORDED_TMP117; },
    circuitFor,
  };
})();
