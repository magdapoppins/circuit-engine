import { describe, expect, it, vi } from "vitest";
import { createApiClient, createKitClient, normalizeHistory, normalizeLedger, normalizeRun, normalizeStored, paymentRequired } from "../src/lib/ui/kitClient";
import { KIT_RUN_CREDITS, PACKS } from "../src/lib/ledger";
import { GATES, MUTATIONS } from "../src/lib/ui/kitTypes";
import { MOCK_KIT_CREDITS, createMockClient, mockDuration, mockRunAt } from "../src/lib/ui/mockKit";
import { CREDIT_PACK, KIT_PRICE, PRICE_LINE, creditsAsEur } from "../src/lib/ui/money";
import { qrMatrix } from "../src/lib/ui/qr";
import { BADGE_PROVEN, BRAND, CAPTION, TAGLINE, breakOutcome, circuitFaults, compileDetail, decidedGates, historyLine, lamps, linkedRows, moneyText, proofLevelText, readingLabel, revealRun, rowsOfRun, withStrapMoved, sessionRows, shortTx, sourceLabel, totals, traceText } from "../src/lib/ui/view";

describe("mock kit script", () => {
  it("passes every gate without a mutation and shows a reading", () => {
    const run = mockRunAt("k1", null, mockDuration(null));
    expect(run.status).toBe("done");
    expect(run.proven).toBe(true);
    expect(GATES.map((g) => run.gate[g.key].state)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(run.reading).toBe("25.00 °C");
    expect(run.trace.map(traceText)).toEqual(["W 0x48 ACK  0F", "R 0x48 ACK  01 17", "W 0x48 ACK  01", "R 0x48 ACK  02 20", "W 0x48 ACK  00", "R 0x48 ACK  0C 80"]);
    expect(run.proof_level).toBe("host-model");
    expect(circuitFaults(run.circuit!.model!).note).toBeNull();
    expect(run.ledger.reversed).toBe(false);
    expect(run.facts.some((f) => f.state === "disputed")).toBe(true);
  });

  it("lets facts arrive one by one and lights the gates in order", () => {
    expect(mockRunAt("k1", null, 1).facts).toHaveLength(1);
    expect(mockRunAt("k1", null, 3).facts.length).toBeGreaterThan(3);
    const mid = mockRunAt("k1", null, 7);
    expect(mid.circuit?.model?.pins).toHaveLength(6);
    expect(lamps(mid)).toEqual({ compile: "running", checks: "idle", firstContact: "idle", examples: "idle" });
  });

  it("orders the break buttons as the demo script does", () => {
    expect(MUTATIONS.map((m) => [m.key, m.label, m.note])).toEqual([
      ["1", "Flip address pin", "move the address strap"],
      ["2", "Swap SDA/SCL", "swap data and clock"],
      ["3", "Remove pull-ups", "remove bus resistors"],
    ]);
  });

  it.each(["flip-strap", "swap-bus"] as const)("%s passes the static checks, fails the run on a NACK and reverses", (mutate) => {
    const run = mockRunAt("k2", mutate, mockDuration(mutate));
    expect(run.proven).toBe(false);
    expect(lamps(run)).toEqual({ compile: "pass", checks: "pass", firstContact: "fail", examples: "skipped" });
    expect(traceText(run.trace[run.trace.length - 1])).toBe("W 0x48 NACK");
    expect(breakOutcome(run)).toBe("passes every static check");
    expect(run.reading).toBeNull();
    expect(run.ledger.reversed).toBe(true);
  });

  it("flips exactly one strap and says why in plain words", () => {
    const run = mockRunAt("k2", "flip-strap", mockDuration("flip-strap"));
    expect(run.reason).toBe("firmware calls 0x48; this circuit answers at 0x49");
    expect(circuitFaults(run.circuit!.model!)).toMatchObject({ straps: ["ADD0"], swapped: false, noPullup: [] });
    expect(circuitFaults(mockRunAt("k2", "swap-bus", 99).circuit!.model!)).toMatchObject({ straps: [], swapped: true, noPullup: [] });
  });

  it("catches missing pull-ups before the run: nothing goes onto the bus", () => {
    const run = mockRunAt("k3", "no-pullups", mockDuration("no-pullups"));
    expect(run.proven).toBe(false);
    expect(lamps(run)).toEqual({ compile: "pass", checks: "fail", firstContact: "skipped", examples: "skipped" });
    expect(run.trace).toEqual([]);
    expect(breakOutcome(run)).toBe("caught before the run");
    expect(run.ledger.reversed).toBe(true);
    expect(circuitFaults(run.circuit!.model!).noPullup).toEqual(["SDA", "SCL"]);
  });

  it("keeps a ledger: debit stays on a pass, comes back on a fail, 402 when empty", async () => {
    let now = 0;
    const client = createMockClient({ balance: 2 * MOCK_KIT_CREDITS, now: () => now });
    const pass = await client.start("TMP117");
    if (!pass.ok) throw new Error("expected a run");
    now += 60_000;
    expect((await client.get(pass.id)).proven).toBe(true);
    expect(await client.balance()).toBe(MOCK_KIT_CREDITS);

    const fail = await client.start("TMP117", "flip-strap");
    if (!fail.ok) throw new Error("expected a run");
    expect(await client.balance()).toBe(0);
    now += 60_000;
    const failed = await client.get(fail.id);
    await client.get(fail.id);
    expect(await client.balance()).toBe(MOCK_KIT_CREDITS);
    const rows = await client.ledger();
    expect(rows.map((r) => r.kind)).toEqual(["reverse", "debit", "debit"]);
    expect(totals(rows)).toMatchObject({ debited: 2 * MOCK_KIT_CREDITS, returned: MOCK_KIT_CREDITS, charged: MOCK_KIT_CREDITS });
    // the reversal hangs under the debit it returns, with our reason
    const lines = linkedRows(rows);
    expect(lines.map((l) => [l.row.kind, l.reverses?.id ?? null])).toEqual([["debit", null], ["reverse", rows[1].id], ["debit", null]]);
    expect(lines[1].row).toMatchObject({ reversal_of: rows[1].id, reason: "firmware calls 0x48; this circuit answers at 0x49" });
    expect(rowsOfRun(rows, failed).reverse?.amount).toBe(MOCK_KIT_CREDITS);

    const empty = createMockClient({ balance: 0 });
    const refused = await empty.start("TMP117");
    expect(refused).toMatchObject({ ok: false, kind: "payment_required" });
    empty.simulateTopUp?.();
    expect((await empty.start("TMP117")).ok).toBe(true);
  });
});

describe("API shapes", () => {
  it("reads the run of the contract, wrapped or not, and tolerates gaps", () => {
    const wire = {
      id: "kit_1", status: "done", stage: "done", mpn: "TMP117",
      facts: [{ name: "Address", value: "0x48", source_url: "https://www.ti.com/lit/ds/symlink/tmp117.pdf#page=19", state: "agreed" }, { name: "x", value: { a: 1 }, state: "disputed" }],
      status_line: { lifecycle: "active", stock: { in_stock: true, quantity: 120 }, price: { amount: 2.3, currency: "EUR", per_qty: 1 }, as_of: "2026-12-03T12:00:00Z" },
      trace: [{ dir: "W", address: 72, ack: false, bytes: "" }],
      circuit: { svg: "<svg/>", ato: "module X:" },
      gate: { compile: { state: "pass", detail: "ok" }, checks: { state: "pass", detail: "" }, first_contact: { state: "fail", detail: "NACK" } },
      log: ["a", 3, "b"], reason: "no answer", proven: false, ledger: { debit_tx: "cct_1", reversed: true, balance: 30 },
    };
    for (const input of [wire, { kit: wire }]) {
      const run = normalizeRun(input);
      expect(run.facts[0]).toMatchObject({ page: 19, state: "agreed" });
      expect(run.facts[1].value).toBe('{"a":1}');
      // lifecycle only: price and stock are not carried to the screen
      expect(run.status_line).toEqual({ lifecycle: "active", as_of: "2026-12-03T12:00:00Z", text: null });
      expect(run.trace.map(traceText)).toEqual(["W 0x48 NACK"]);
      expect(run.gate.firstContact).toEqual({ state: "fail", detail: "NACK" });
      expect(run.gate.examples.state).toBe("pending");
      expect(run.log).toEqual(["a", "b"]);
      expect(run.proven).toBe(false);
      expect(run.ledger).toMatchObject({ debit_tx: "cct_1", reversed: true, balance: 30 });
    }
    const bare = normalizeRun({ id: "k", status: "running" });
    expect(bare.proven).toBeNull();
    expect(bare.circuit).toBeNull();
    expect(lamps(bare).compile).toBe("idle");
  });

  it("reads the kit job of the kit API: lamps, bus trace, circuit, facts, plain reason", () => {
    const bus = { device_answers: true, address: 73, strap_address: 73, straps: "ADD0 = 3V3", faults: [], firmware: { sda_gpio: 21, scl_gpio: 22, address: 72 } };
    const circuit = {
      mpn: "TMP117",
      part: { pins: [{ number: "1", name: "SCL", role: "i2c_scl", net: "SCL" }, { number: "4", name: "ADD0", role: "address", net: "3V3" }, { number: "6", name: "SDA", role: "i2c_sda", net: "SDA" }] },
      passives: [{ ref: "R1", purpose: "pullup", value: 5000, a: "3V3", b: "SDA" }, { ref: "R2", purpose: "pullup", value: 5000, a: "3V3", b: "SCL" }, { ref: "C1", purpose: "decoupling", value: 1e-7, a: "3V3", b: "GND" }],
      mcu: { rail: { net: "3V3", voltage: 3.3 }, ground_net: "GND", sda: { gpio: 21, net: "SDA" }, scl: { gpio: 22, net: "SCL" } },
      straps: [{ pin: "ADD0", level: "SUPPLY" }],
      datasheet: { address_table: [{ address: 72, straps: { ADD0: "GND" } }, { address: 73, straps: { ADD0: "SUPPLY" } }] },
    };
    const spec = { manufacturer: "Texas Instruments", datasheet_url: "https://ti.com/lit/ds/symlink/tmp117.pdf", bus: "I2C", i2c_addresses: [72, 73], worked_examples: [{ raw_hex: "0x0C80", expected_value: 25, unit: "°C" }], disputed: [] };
    const gate = (firstContact: object, pass: boolean) => ({ compile: { pass: true, reason: "ato build: 9 stages passed up to the sign-in-gated part picker", driver: { pass: true, reason: "the driver and its example sketch build for esp32dev (PlatformIO)" } }, checks: { pass: true, reason: "12 checks pass" }, firstContact, examples: { pass, reason: pass ? "11 of 11" : "not read", passed: pass ? 11 : 0, total: 11 } });
    const failedJob = {
      ledger: { credits: 100, debit_tx: "cct_1", reverse_tx: "cct_2", reversed: true },
      job: {
        id: "kit_0123456789abcdef", status: "done", mpn: "TMP117", mutate: "flip-strap", progress: ["base kit: reused"], proven: false, error: null,
        result: {
          mpn: "TMP117", proven: false, facts: { driver: spec, circuit: null }, circuit, svg: "<svg/>", ato: "module X:",
          gate: gate({ pass: false, reason: "the firmware talks to 0x48; on this circuit ADD0 = 3V3 selects 0x49, so nothing acknowledged", bus, transactions: [{ direction: "W", address: 72, ack: false, bytes: "" }] }, false),
          evidence: { date: "2026-12-03", simulated: "The sensor, the I2C bus and the ESP32 core are emulated on the host; nothing ran on real silicon." },
        },
      },
    };
    const failed = normalizeRun(failedJob);
    expect(failed).toMatchObject({ id: "kit_0123456789abcdef", status: "done", mutate: "flip-strap", proven: false, date: "2026-12-03", proof_level: "host-model" });
    expect(lamps(failed)).toEqual({ compile: "pass", checks: "pass", firstContact: "fail", examples: "fail" });
    expect(failed.trace.map(traceText)).toEqual(["W 0x48 NACK"]);
    expect(failed.ledger).toEqual({ debit_tx: "cct_1", reverse_tx: "cct_2", credits: 100, reversed: true, balance: null });
    // lamp 1 is the PlatformIO build: it never carries the atopile sentence
    expect(failed.gate.compile.detail).toBe("the driver and its example sketch build for esp32dev (PlatformIO)");
    expect(failed.gate.firstContact.detail).toBe("firmware calls 0x48; this circuit answers at 0x49");
    expect(failed.reason).toBe("firmware calls 0x48; this circuit answers at 0x49");
    expect(failed.circuit?.model).toMatchObject({ address: 73, firmware: { address: 72, straps: { ADD0: "GND" } } });
    expect(circuitFaults(failed.circuit!.model!).straps).toEqual(["ADD0"]);
    // while the job runs it only says what it changed: the stored drawing gets that one strap moved
    const storedModel = normalizeStored({ kit: { mpn: "TMP117", facts: { driver: spec, circuit: null }, circuit: { ...circuit, part: { pins: circuit.part.pins.map((p) => (p.name === "ADD0" ? { ...p, net: "GND" } : p)) }, straps: [{ pin: "ADD0", level: "GND" }] } } })!.circuit!.model!;
    const moved = withStrapMoved(storedModel, "ADD0 moved from GND to SUPPLY: the datasheet's table gives 0x49 instead of 0x48");
    expect(moved).toMatchObject({ address: 0x49, firmware: { address: 0x48, straps: { ADD0: "GND" } }, straps: [{ pin: "ADD0", level: "SUPPLY" }] });
    expect(circuitFaults(moved!).straps).toEqual(["ADD0"]);
    expect(withStrapMoved(storedModel, "SDA and SCL trade places at the part")).toBeNull();
    expect(failed.facts.find((f) => f.name === "Bus")).toMatchObject({ value: "I2C · address 0x48 (selected) · 1 other by strap", source_url: "https://ti.com/lit/ds/symlink/tmp117.pdf" });

    const passedJob = structuredClone(failedJob);
    passedJob.job.result.evidence.simulated = "Simulated bus; driver compiled for ESP32 (PlatformIO). The same source runs natively against a sensor model built from the same datasheet reading.";
    Object.assign(passedJob.job, { mutate: null, proven: true });
    Object.assign(passedJob.job.result, { proven: true, gate: gate({ pass: true, reason: "reached the part", bus: { ...bus, address: 72 }, transactions: [{ direction: "W", address: 72, ack: true, bytes: "00" }, { direction: "R", address: 72, ack: true, bytes: "0c 80" }] }, true) });
    const passed = normalizeRun(passedJob);
    expect(passed.trace.map(traceText)).toEqual(["W 0x48 ACK  00", "R 0x48 ACK  0C 80"]);
    expect(passed.trace[1].note).toBe("datasheet: 25 °C");
    expect(passed).toMatchObject({ proven: true, proof_level: "host-model", reading: "25 °C", reason: null, reading_raw: "0x0C80", examples: { passed: 11, total: 11 } });
    expect(readingLabel(passed)).toBe("datasheet example 0x0C80 → 25 °C, 11 of 11 matched");

    // the lamps are released one at a time; the verdict, the reading and the reversal wait for the last one
    expect(decidedGates(failed)).toBe(4);
    const two = revealRun(failed, 2, false);
    expect(lamps(two)).toEqual({ compile: "pass", checks: "pass", firstContact: "running", examples: "idle" });
    expect(two).toMatchObject({ status: "running", proven: null, reason: null, trace: [], ledger: { reversed: false } });
    expect(revealRun(failed, 3, false).trace).toHaveLength(1);
    expect(revealRun(failed, 4, true)).toBe(failed);

    const running = normalizeRun({ job: { id: "kit_1", status: "running", mpn: "TMP117", progress: ["driver: reused", "atopile: ok"], proven: null, result: null } });
    expect(running).toMatchObject({ status: "running", stage: "atopile: ok", proven: null, trace: [], proof_level: null });
    expect(decidedGates(running)).toBe(0);
    // a progress line with a file path never reaches the screen
    expect(normalizeRun({ job: { id: "kit_1", status: "running", progress: ["base kit: reused /home/x/out/kit/TMP117/base.json"], result: null } }).stage).toBe("running");
    expect(normalizeRun({ job: { id: "kit_2", status: "error", error: "no datasheet found", result: null } })).toMatchObject({ status: "done", proven: false, reason: "no datasheet found" });
  });

  it("reads the stored kit for the idle screen: drawn large when it carries the circuit JSON", () => {
    const facts = { driver: { datasheet_url: "https://ti.com/x.pdf", bus: "I2C", i2c_addresses: [72] }, circuit: null };
    const bare = normalizeStored({ kit: { mpn: "TMP117", generated_at: "2026-12-03T08:41:36.909Z", facts, svg: "<svg/>", ato: "", driver: { files: [] } } });
    expect(bare).toMatchObject({ stage: "stored", proven: null, trace: [], circuit: { svg: "<svg/>", model: null }, status_line: { lifecycle: null, as_of: "2026-12-03T08:41:36.909Z" } });
    expect(bare?.source).toMatchObject({ agreed: null, url: "https://ti.com/x.pdf", built_at: null, watched: false });
    const full = normalizeStored({ kit: { mpn: "TMP117", facts: { driver: { ...facts.driver, fetched_at: "2026-12-03T08:31:25.304Z", facts: { agreed: 70, disputed: 0 } }, circuit: { agreed: 24, disputed: [] } }, built_at: "2026-12-03T08:32:09.676Z", examples: { passed: 11, total: 11 }, watched: true, driver_verdict: "proven against datasheet https://ti.com/x.pdf in simulation, 2026-12-03" } });
    expect(full?.source).toMatchObject({ agreed: 94, disputed: 0, read_at: "2026-12-03T08:31:25.304Z", built_at: "2026-12-03T08:32:09.676Z", examples: { passed: 11, total: 11 }, watched: true });
    expect(compileDetail(null)).toBe("the driver and its sketch build for esp32dev");
    expect(compileDetail("2026-12-03T08:32:09.676Z")).toMatch(/^passed · built 2026-12-03 \d\d:32 \(stored kit\)$/);
    const circuit = { mpn: "TMP117", part: { pins: [{ number: "4", name: "ADD0", role: "address", net: "GND" }] }, passives: [], mcu: { rail: { net: "3V3", voltage: 3.3 }, ground_net: "GND", sda: { gpio: 21, net: "SDA" }, scl: { gpio: 22, net: "SCL" } }, straps: [{ pin: "ADD0", level: "GND" }], datasheet: { address_table: [{ address: 72, straps: { ADD0: "GND" } }] } };
    expect(normalizeStored({ kit: { mpn: "TMP117", facts, svg: "<svg/>", circuit } })?.circuit?.model).toMatchObject({ address: 72, firmware: null });
    expect(normalizeStored({ error: { code: "not_found" } })).toBeNull();
  });

  it("distinguishes a missing preview from a rejected key or broken response", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: "not_found" } }, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ error: { message: "Key not accepted" } }, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ unexpected: true }));
    vi.stubGlobal("fetch", fetch);
    try {
      expect(await createApiClient("").stored!("TMP1075")).toBeNull();
      expect(fetch).not.toHaveBeenCalled();
      const client = createApiClient("test-key");
      await expect(client.stored!("TMP1075")).resolves.toBeNull();
      await expect(client.stored!("TMP1075")).rejects.toThrow("Key not accepted");
      await expect(client.stored!("TMP1075")).rejects.toThrow("invalid kit preview");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("replays the recorded runs in the screen's current shape", async () => {
    const client = createKitClient({ mock: false, replay: true, apiKey: "" });
    const stored = await client.stored!("TMP117");
    expect(stored?.circuit?.model?.address).toBe(0x48);
    const started = await client.start("TMP117", "flip-strap");
    if (!started.ok) throw new Error("expected a replayed run");
    let run = await client.get(started.id);
    for (let i = 0; i < 100 && run.status !== "done"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      run = await client.get(started.id);
    }
    expect(run).toMatchObject({ status: "done", proven: false, proof_level: "host-model", reason: "firmware calls 0x48; this circuit answers at 0x49" });
    expect(run.trace.map(traceText)).toEqual(["W 0x48 NACK", "W 0x48 NACK", "W 0x48 NACK"]);
    expect(circuitFaults(run.circuit!.model!).straps).toEqual(["ADD0"]);
    const lines = linkedRows(await client.ledger());
    expect(lines.map((l) => l.row.kind)).toEqual(["debit", "reverse"]);
    expect(lines[1].reverses?.id).toBe(lines[0].row.id);
  });

  it("shows money in credits and euros from one constant, and a QR code of a link", () => {
    expect(PRICE_LINE).toBe("1 kit = 100 credits = EUR 9.50");
    expect(creditsAsEur(2 * KIT_PRICE.credits)).toBe("EUR 19.00");
    const qr = qrMatrix("https://www.creem.io/test/checkout/prod_x/ch_y");
    expect(qr.size).toBeGreaterThanOrEqual(25);
    expect(qr.path.startsWith("M0 0h1v1h-1z")).toBe(true);
  });

  it("takes the price from the ledger module's constants", () => {
    expect(KIT_PRICE.credits).toBe(KIT_RUN_CREDITS);
    expect(CREDIT_PACK).toEqual({ credits: PACKS["200"].credits, eur: PACKS["200"].price_cents / 100 });
    expect(KIT_PRICE.eur).toBe((KIT_RUN_CREDITS * PACKS["200"].price_cents) / 100 / PACKS["200"].credits);
    expect(moneyText("−", 100, 9.5)).toBe("−100 cr (EUR 9.50)");
    expect(shortTx("cct_1Abcdefghijklmnopq9XyZ")).toBe("cct_1Abc…9XyZ");
    expect(shortTx(null)).toBeNull();
  });

  it("counts this session's runs only: returned never exceeds charged", () => {
    const row = (id: string, item_id: string, kind: "debit" | "reverse") => ({ id, item_id, kind, amount: 100, creem_tx_id: `cct_${id}`, created_at: "", label: "", reversal_of: null, reason: null });
    // an older run's reversal is in the ledger, its debit is beyond the page: the session view ignores both
    const rows = [row("4", "kit_b", "reverse"), row("3", "kit_b", "debit"), row("2", "kit_a", "debit"), row("1", "kit_old", "reverse")];
    const ours = sessionRows(rows, ["kit_a", "kit_b"]);
    expect(ours.map((r) => r.id)).toEqual(["4", "3", "2"]);
    expect(totals(ours)).toMatchObject({ debited: 200, returned: 100 });
    expect(totals(sessionRows(rows, []))).toMatchObject({ debited: 0, returned: 0 });
  });

  it("reads the page history and leaves out what was not stated", () => {
    const history = normalizeHistory({ product_url: "https://www.ti.com/product/TMP117", captures: [{ acquired_at: "2019-06-20T09:17:55Z", lifecycle: "Active", datasheet_rev: null }, { acquired_at: "2021-12-01T12:28:09Z", lifecycle: "not stated", datasheet_rev: null }, { acquired_at: "2026-11-30T01:08:35Z", lifecycle: "not stated", datasheet_rev: "REV D" }] });
    expect(history?.captures).toHaveLength(2);
    expect(historyLine(history)).toBe("maker's page: Active on 2019-06-20, datasheet REV D on 2026-11-30");
    expect(normalizeHistory({ captures: [{ acquired_at: "2021-12-01T12:28:09Z", lifecycle: "not stated", datasheet_rev: null }] })).toBeNull();
    expect(historyLine(null)).toBeNull();
  });

  it("reads the ledger and the 402 of docs/api.md", () => {
    const rows = normalizeLedger({ entries: [{ id: "led_1", item_id: "kit_1", kind: "reverse", amount: 10, creem_tx_id: "cct_1", created_at: "2026-12-03T10:00:00Z", item: { kind: "kit", status: "done", input: { mpn: "TMP117" } } }] });
    expect(rows[0]).toMatchObject({ kind: "reverse", amount: 10, label: "kit TMP117 not proven", reversal_of: null, reason: null });
    expect(normalizeLedger({ entries: [{ id: "led_2", kind: "reverse", amount: 100, reversal_of: "led_1", reason: "kit_run_not_proven", cause: "no ACK at 0x48", amount_eur: 9.5 }] })[0]).toMatchObject({ reversal_of: "led_1", reason: "no ACK at 0x48" });
    expect(normalizeLedger({ entries: [{ id: "led_3", kind: "reverse", amount: 100, reason: "kit_run_not_proven" }] })[0].reason).toBeNull();
    expect(paymentRequired({ price: 100, balance: 0 }).required).toBe(100);
    expect(paymentRequired({ error: { code: "payment_required", message: "m" }, required: 3, balance: 0, topup: { checkout_url: "https://c" } })).toEqual({ required: 3, balance: 0, checkout_url: "https://c", message: "m" });
  });

  it("words sources and claims as the vision says", () => {
    expect(sourceLabel("https://www.ti.com/lit/ds/symlink/tmp117.pdf", 19)).toBe("ti.com · p. 19");
    expect(sourceLabel("https://www.ti.com/x.pdf", null)).toBe("ti.com");
    expect([BRAND, TAGLINE]).toEqual(["CIRCUIT ENGINE", "First contact, or your credit back."]);
    expect(CAPTION).toBe("SIMULATED BUS · CREEM TEST MODE");
    expect(BADGE_PROVEN).toBe("PROVEN");
    // nothing on screen says the firmware ran on an emulated or real ESP32
    expect([CAPTION, proofLevelText("host-model"), proofLevelText("compiled-only"), ...GATES.flatMap((g) => [g.label, g.sub])].join(" ")).not.toMatch(/emulat|on (an|a real) ESP32/i);
    expect(GATES[0].label).toBe("Compiles for ESP32 (PlatformIO)");
  });
});
