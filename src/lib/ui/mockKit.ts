// MOCK MODE: a scripted TMP117 kit run (one that passes, three mutations that fail) and an in-memory ledger,
// so the screen can be shown before /api/v1/kit exists. Nothing here reads a datasheet, compiles or simulates.
// Every value is written by hand; the screen shows a "MOCK DATA" badge whenever this file is in use.
import { GATES, type GateKey, type GateStep, type KitClient, type KitFact, type KitRun, type LedgerRow, type Mutation, type StartResult, type TraceLine } from "./kitTypes";
import { MOCK_ATO, mockCircuit } from "./mockCircuit";
import { CREDIT_PACK, KIT_PRICE, creditsAsEur, eur } from "./money";

/** Mock price of one kit: the screen's price constant (money.ts). The real charge is the ledger's. */
export const MOCK_KIT_CREDITS = KIT_PRICE.credits;
export const MOCK_START_BALANCE = 200;
export const MOCK_PACK_CREDITS = CREDIT_PACK.credits;

const DS = "https://www.ti.com/lit/ds/symlink/tmp117.pdf";
const fact = (name: string, value: string, page: number, state: KitFact["state"] = "agreed"): KitFact => ({ name, value, source_url: `${DS}#page=${page}`, page, state });

/** [seconds into the run, fact] */
const FACTS: [number, KitFact][] = [
  [0.9, fact("Bus", "I2C, up to 400 kHz", 1)],
  [1.5, fact("Address", "0x48 with ADD0 = GND (0x49 V+, 0x4A SDA, 0x4B SCL)", 19)],
  [2.1, fact("Registers", "Temp_Result 0x00 · Configuration 0x01 · Device_ID 0x0F = 0x0117", 24)],
  [2.7, fact("Timing", "15.5 ms per conversion, 1 s cycle", 6)],
  [3.2, fact("Formula", "T(°C) = raw (signed 16-bit) × 0.0078125", 25)],
  [3.7, fact("Supply", "1.8 V to 5.5 V; pull-ups on SDA, SCL", 4)],
  [4.2, fact("EEPROM write", "readings disagree: 7 ms / not stated", 7, "disputed")],
];

const T = { circuit: 5.0, driver: 5.6, compile: 8.2, checks: 9.0, contact: 11.0, examples: 12.4, done: 12.8, failDone: 11.6, checkFailDone: 9.6 };
/** Seconds a mock run takes. Missing pull-ups are caught by the circuit check, so that run never starts. */
export const mockDuration = (mutate: Mutation | null) => (mutate === "no-pullups" ? T.checkFailDone : mutate ? T.failDone : T.done);

const tx = (dir: "W" | "R", ack: boolean, bytes = "", note: string | null = null): TraceLine => ({ dir, address: 0x48, ack, bytes, note });
/** [seconds into the run, transaction] of the passing run: device id, configuration, then a datasheet example. */
const PASS_TRACE: [number, TraceLine][] = [
  [9.8, tx("W", true, "0F")],
  [10.1, tx("R", true, "01 17", "device id 0x0117")],
  [10.4, tx("W", true, "01")],
  [10.7, tx("R", true, "02 20", "config, reset value")],
  [11.4, tx("W", true, "00")],
  [11.8, tx("R", true, "0C 80", "datasheet: 25 °C")],
];
const NACKS: [number, TraceLine][] = [
  [9.8, tx("W", false)],
  [10.2, tx("W", false)],
  [10.6, tx("W", false)],
];

const FAILS: Record<Mutation, { checks: GateStep; contact: string | null; trace: [number, TraceLine][]; log: string[]; reason: string }> = {
  "no-pullups": {
    checks: { state: "fail", detail: "no pull-up on SDA and SCL: caught before the run" },
    contact: null,
    trace: [],
    log: ["run not started: the circuit check failed"],
    reason: "no pull-ups on SDA and SCL; the circuit check caught it before the run",
  },
  "flip-strap": {
    checks: { state: "pass", detail: "7 of 7 checks pass (0x49 is a valid address)" },
    contact: "firmware calls 0x48; this circuit answers at 0x49",
    trace: NACKS,
    log: ["bus built from circuit: sensor model at 0x49 (ADD0 = 3V3), pull-ups present", "I2C begin(21, 22) 400 kHz", "W 0x48 NACK (3 tries)"],
    reason: "firmware calls 0x48; this circuit answers at 0x49",
  },
  "swap-bus": {
    checks: { state: "pass", detail: "7 of 7 checks pass (the checks do not see a swap)" },
    contact: "no ACK at 0x48: data and clock are crossed at the part",
    trace: NACKS,
    log: ["bus built from circuit: sensor SDA on GPIO22, SCL on GPIO21, pull-ups present", "I2C begin(21, 22) 400 kHz", "W 0x48 NACK (3 tries)"],
    reason: "firmware opens SDA on GPIO21 and SCL on GPIO22; this circuit wires them the other way round",
  },
};

const DRIVER_FILES = [
  { path: "src/TMP117.h", content: "// MOCK: stands in for the generated header\nclass TMP117 { public: bool begin(uint8_t address = 0x48); float readCelsius(); };\n" },
  { path: "src/TMP117.cpp", content: "// MOCK: stands in for the generated source\n" },
  { path: "examples/read/read.ino", content: "// MOCK: stands in for the generated example sketch\n" },
];

/** The run as it looks `seconds` after it started. Pure: the same inputs give the same run. */
export function mockRunAt(id: string, mutate: Mutation | null, seconds: number): KitRun {
  const t = seconds;
  const log: string[] = [];
  const say = (at: number, line: string) => {
    if (t >= at) log.push(`${at.toFixed(1).padStart(4)}s  ${line}`);
  };
  const pending = (detail = ""): GateStep => ({ state: "pending", detail });
  const gate = Object.fromEntries(GATES.map((g) => [g.key, pending()])) as Record<GateKey, GateStep>;
  const fail = mutate ? FAILS[mutate] : null;
  const end = mockDuration(mutate);

  say(0, `job ${id} accepted: TMP117${mutate ? ` (mutation: ${mutate})` : ""}, ${MOCK_KIT_CREDITS} credits debited`);
  say(0.4, "datasheet: ti.com/lit/ds/symlink/tmp117.pdf, read twice");
  for (const [at, f] of FACTS) say(at, `fact ${f.state}: ${f.name}`);
  say(4.6, "lifecycle: active");
  say(T.circuit, `circuit: U1 TMP117, ${mutate === "no-pullups" ? "no pull-ups" : "R1 R2 4.7k pull-ups"}, C1 100n, ADD0 = ${mutate === "flip-strap" ? "3V3" : "GND"}`);
  say(T.driver, "driver: TMP117.h, TMP117.cpp, examples/read/read.ino");
  say(T.driver + 0.2, "$ pio run -e esp32dev");
  say(6.9, "Compiling .pio/build/esp32dev/lib/TMP117/TMP117.cpp.o");
  say(7.6, "Linking .pio/build/esp32dev/firmware.elf");
  say(T.compile, "compile SUCCESS: flash 271 kB, RAM 21 kB");
  if (t >= T.driver) gate.compile = pending("pio run -e esp32dev");
  if (t >= T.compile) gate.compile = { state: "pass", detail: "flash 271 kB, RAM 21 kB" };

  if (t >= T.compile) gate.checks = pending("comparing the circuit with the datasheet");
  if (t >= T.checks) gate.checks = fail ? fail.checks : { state: "pass", detail: "7 of 7 checks pass" };
  say(T.checks, `circuit checks: ${gate.checks.detail}`);

  const runs = !fail || fail.contact !== null;
  if (runs) {
    if (t >= T.checks) gate.firstContact = pending("running the sketch against the sensor model");
    say(T.checks + 0.2, fail ? fail.log[0] : "bus built from circuit: sensor model at 0x48 (ADD0 = GND), pull-ups present");
    say(T.checks + 0.5, "sketch started against the sensor model");
  }
  if (fail && fail.contact === null) {
    say(T.checks + 0.1, fail.log[0]);
    say(T.checks + 0.3, `reversal: ${MOCK_KIT_CREDITS} credits returned`);
    say(T.checkFailDone, "NOT PROVEN, not charged");
  } else if (fail) {
    fail.log.slice(1).forEach((line, index) => say(T.checks + 0.8 + index * 0.9, line));
    say(11.0, "first contact FAILED");
    say(11.3, `reversal: ${MOCK_KIT_CREDITS} credits returned`);
    say(T.failDone, "NOT PROVEN, not charged");
    if (t >= 11.0) gate.firstContact = { state: "fail", detail: fail.contact! };
  } else {
    say(9.7, "I2C begin(21, 22) 400 kHz");
    say(T.contact, "first contact OK");
    say(11.9, "datasheet examples: 0x0C80 = 25 C, 0xFFF8 = -0.0625 C, 0x8000 = -256 C");
    say(T.done, "PROVEN: charge stays");
    if (t >= T.contact) {
      gate.firstContact = { state: "pass", detail: "ACK at 0x48, device id 0x0117" };
      gate.examples = pending("3 worked examples from the datasheet");
    }
    if (t >= T.examples) gate.examples = { state: "pass", detail: "3 of 3 worked examples" };
  }
  const failedAt = fail ? (fail.contact === null ? T.checks : 11.0) : Infinity;
  const reversedAt = failedAt + 0.3;

  const done = t >= end;
  const stage = done ? "done" : t < T.circuit ? "reading the datasheet" : t < T.driver ? "drawing the circuit" : t < T.compile ? "compiling" : t < T.checks ? "checking the circuit" : fail || t < T.contact ? "first contact" : "datasheet examples";
  return {
    id,
    status: done ? "done" : "running",
    stage,
    mpn: "TMP117",
    mutate,
    facts: FACTS.filter(([at]) => t >= at).map(([, f]) => f),
    status_line: t >= 4.6 ? { lifecycle: "active", as_of: "today", text: null } : null,
    circuit: t >= T.circuit ? { svg: null, ato: MOCK_ATO, model: mockCircuit(mutate) } : null,
    driver: t >= T.driver ? { files: DRIVER_FILES } : null,
    gate,
    trace: (fail ? fail.trace : PASS_TRACE).filter(([at]) => t >= at).map(([, line]) => line),
    proof_level: runs ? "host-model" : "compiled-only",
    log,
    reading: !fail && t >= T.examples ? "25.00 °C" : null,
    proven: done ? !fail : null,
    reason: fail && t >= failedAt ? fail.reason : null,
    date: null,
    ledger: { debit_tx: `mock_tx_${id}`, reversed: t >= reversedAt, balance: null },
  };
}

interface MockOptions {
  balance?: number;
  /** Multiplies the script's clock; screenshots use it to get to the end quickly. */
  speed?: number;
  now?: () => number;
}

/** A KitClient that plays the script and keeps a balance and a ledger in memory. */
export function createMockClient(options: MockOptions = {}): KitClient {
  const now = options.now ?? (() => Date.now());
  const speed = options.speed && options.speed > 0 ? options.speed : 1;
  let balance = options.balance ?? MOCK_START_BALANCE;
  let seq = 0;
  const rows: LedgerRow[] = [];
  const runs = new Map<string, { mutate: Mutation | null; started: number; reversed: boolean; debit: string }>();
  const add = (kind: LedgerRow["kind"], amount: number, item_id: string | null, label: string, link: { reversal_of: string | null; reason: string | null } = { reversal_of: null, reason: null }) => {
    const id = `led_mock_${rows.length + 1}`;
    rows.unshift({ id, item_id, kind, amount, creem_tx_id: item_id ? `mock_tx_${item_id}` : null, created_at: new Date(now()).toISOString(), label, ...link });
    return id;
  };

  return {
    mock: true,
    async start(_mpn: string, mutate?: Mutation): Promise<StartResult> {
      if (balance < MOCK_KIT_CREDITS)
        return {
          ok: false,
          kind: "payment_required",
          payment: { required: MOCK_KIT_CREDITS, balance, checkout_url: "https://checkout.example/mock-200-credits", message: `A kit costs ${MOCK_KIT_CREDITS} credits (${creditsAsEur(MOCK_KIT_CREDITS)}); the balance is ${balance}.` },
        };
      const id = `kit_mock_${++seq}`;
      balance -= MOCK_KIT_CREDITS;
      const debit = add("debit", MOCK_KIT_CREDITS, id, `kit TMP117${mutate ? ` (${mutate})` : ""}`);
      runs.set(id, { mutate: mutate ?? null, started: now(), reversed: false, debit });
      return { ok: true, id };
    },
    async get(id: string): Promise<KitRun> {
      const entry = runs.get(id);
      if (!entry) throw new Error(`unknown mock run ${id}`);
      const run = mockRunAt(id, entry.mutate, ((now() - entry.started) / 1000) * speed);
      if (run.ledger.reversed && !entry.reversed) {
        entry.reversed = true;
        balance += MOCK_KIT_CREDITS;
        add("reverse", MOCK_KIT_CREDITS, id, `kit TMP117 (${entry.mutate}) not proven`, { reversal_of: entry.debit, reason: run.reason });
      }
      const as_of = "today (mock)";
      return { ...run, status_line: run.status_line && { ...run.status_line, as_of }, ledger: { ...run.ledger, balance } };
    },
    async stored() {
      const kit = mockRunAt("", null, T.driver);
      return { ...kit, status: "done", stage: "stored", status_line: { lifecycle: "active", as_of: "today (mock)", text: "Kit generated earlier (mock script)." } };
    },
    async balance() {
      return balance;
    },
    async ledger() {
      return [...rows];
    },
    simulateTopUp() {
      balance += MOCK_PACK_CREDITS;
      add("topup", MOCK_PACK_CREDITS, null, `${MOCK_PACK_CREDITS}-credit pack, ${eur(CREDIT_PACK.eur)} (mock checkout)`);
    },
  };
}
