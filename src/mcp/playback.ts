// Synthetic contract fixtures for MCP tests and local playback. No provider data or credentials.
// Shapes: POST /api/v1/kit -> {job, ledger, poll}; GET /api/v1/kit/:id -> {job, ledger}.
export const PLAYBACK_MPN = "DEMO-I2C-01";
export const PLAYBACK_KEY = "playback-only";
export const PLAYBACK_CHECKOUT = "https://checkout.example.invalid/firstack-playback";
export const PLAYBACK_CREDITS = 100;
const DATE = "2026-12-03T11:00:00Z";
const SOURCE = "https://maker.example.invalid/demo-i2c-01";

export const PAYMENT = {
  error: "payment_required",
  credits_needed: PLAYBACK_CREDITS,
  price: PLAYBACK_CREDITS,
  required: PLAYBACK_CREDITS,
  balance: 0,
  shortfall: PLAYBACK_CREDITS,
  checkout_url: PLAYBACK_CHECKOUT,
  retry_after_payment: true,
  topup: { checkout_url: PLAYBACK_CHECKOUT },
};

export function kitFixture(id: string, mutate: string | null = null) {
  const proven = !mutate;
  const reason = "No ACK at 0x48: the draft circuit now straps the part to 0x49.";
  const verdict = proven ? `proven against the datasheet in simulation, ${DATE.slice(0, 10)}: first contact and 2 worked examples` : `not proven: ${reason}`;
  const ledger = { credits: PLAYBACK_CREDITS, debit_tx: `playback_debit_${id}`, reverse_tx: proven ? null : `playback_reverse_${id}`, reversed: !proven };
  const jobStart = { id, mpn: PLAYBACK_MPN, mutate, status: "running", created_at: DATE };
  const result = {
    mpn: PLAYBACK_MPN, proven,
    driver: { files: [{ path: "DemoI2c.cpp", content: "/* Synthetic playback placeholder; not a usable driver. */\n" }], evidence: null },
    circuit: {
      mpn: PLAYBACK_MPN, source_url: SOURCE, fetched_at: DATE,
      part: { ref: "U1", mpn: PLAYBACK_MPN, package: "DEMO-6", variant: null, pins: [] },
      passives: [],
      mcu: { module: "ESP32", rail: { net: "3V3", voltage: 3.3 }, ground_net: "GND", sda: { gpio: 21, net: "SDA" }, scl: { gpio: 22, net: "SCL" }, io_max_v: 3.3, source_url: SOURCE },
      nets: [], straps: [{ pin: "ADDR", level: proven ? "GND" : "SUPPLY", source_url: SOURCE }],
      datasheet: { source_url: SOURCE, supply: [], pullups_required: true, pullup_ohm: 4700, address_pins: ["ADDR"], address_table: [], decoupling: [], pin_count: 6, disputed: [] },
      notes: ["Synthetic circuit for playback only."],
    },
    ato: "# Synthetic playback; not a usable circuit\n",
    svg: '<svg xmlns="http://www.w3.org/2000/svg"><text y="20">Synthetic playback</text></svg>',
    facts: {
      driver: { mpn: PLAYBACK_MPN, source_url: SOURCE, datasheet_url: SOURCE, datasheet_revision: "demo-1", fetched_at: DATE, bus: "I2C", i2c_addresses: [72, 73], registers: [], worked_examples: [{ measurement_id: "demo", raw: 256, expected_value: 1, unit: "demo-unit" }] },
      circuit: { mpn: PLAYBACK_MPN, source_url: SOURCE, fetched_at: DATE, pullups_required: true, pullup_ohm: 4700 },
    },
    gate: {
      compile: { pass: true, reason: "Synthetic compile pass." },
      checks: { pass: true, reason: "Synthetic static checks pass." },
      firstContact: { pass: proven, reason: proven ? "ACK at 0x48." : reason },
      examples: { pass: proven, reason: proven ? "2 worked examples decoded." : "Could not reach the part.", passed: proven ? 2 : 0, total: 2 },
    },
    evidence: { mpn: PLAYBACK_MPN, proven, mutate, verdict, mutation_applied: proven ? null : "ADDR tied to SUPPLY", failed: proven ? [] : [{ gate: "firstContact", reason }], datasheet_url: SOURCE, date: DATE.slice(0, 10), simulated: "Synthetic playback. No actual code ran on a host model or real silicon." },
  };
  const running = { ...jobStart, finished_at: null, progress: ["Synthetic playback."], proven: null, verdict: null, error: null, result: null };
  const inFlightLedger = { ...ledger, reversed: false, reverse_tx: null };
  return {
    accepted: { job: jobStart, ledger: inFlightLedger, poll: `/api/v1/kit/${id}` },
    running: { job: running, ledger: inFlightLedger },
    terminal: { job: { ...running, status: "done", finished_at: DATE, proven, verdict, result }, ledger },
  };
}

export function playbackApi() {
  let balance = 0;
  let next = 0;
  const entries: Record<string, unknown>[] = [];
  const jobs = new Map<string, { fixture: ReturnType<typeof kitFixture>; polled: boolean }>();
  const entry = (id: string, item_id: string | null, kind: string, reason: string, creem_tx_id: string | null, reversal_of: string | null, cause: string | null = null, amount = PLAYBACK_CREDITS) =>
    entries.unshift({ id, item_id, kind, reason, creem_tx_id, reversal_of, cause, amount, created_at: DATE, item: null });
  return {
    simulateHumanTopUp() {
      balance += 2 * PLAYBACK_CREDITS;
      entry("led_playback_topup", null, "topup", "topup", null, null, null, 2 * PLAYBACK_CREDITS);
    },
    handle(path: string, method: string | undefined, apiKey: string | string[] | undefined, body: unknown) {
      if (apiKey !== PLAYBACK_KEY) return { status: 401, body: { error: { code: "unauthorized" } } };
      if (method === "GET" && path === "/api/v1/balance") return { status: 200, body: { balance, unit: "credits" } };
      if (method === "GET" && path === "/api/v1/ledger") return { status: 200, body: { entries } };
      if (method === "POST" && path === "/api/v1/kit") {
        const args = body as { mpn: unknown; mutate?: unknown } | null;
        if (args?.mpn !== PLAYBACK_MPN || (args.mutate !== undefined && args.mutate !== "flip-strap")) return { status: 400, body: { error: { code: "invalid_request" } } };
        if (balance < PLAYBACK_CREDITS) return { status: 402, body: { ...PAYMENT, balance, shortfall: PLAYBACK_CREDITS - balance } };
        balance -= PLAYBACK_CREDITS;
        const id = `kit_${(++next).toString(16).padStart(16, "0")}`;
        const fixture = kitFixture(id, args.mutate ?? null);
        jobs.set(id, { fixture, polled: false });
        entry(`led_debit_${id}`, id, "debit", "kit_run", fixture.accepted.ledger.debit_tx, null);
        return { status: 202, body: fixture.accepted };
      }
      const job = method === "GET" ? jobs.get(path.slice("/api/v1/kit/".length)) : undefined;
      if (path.startsWith("/api/v1/kit/") && job) {
        if (!job.polled) { job.polled = true; return { status: 200, body: job.fixture.running }; }
        const { job: terminal, ledger } = job.fixture.terminal;
        if (ledger.reversed && !entries.some((e) => e.id === `led_reverse_${terminal.id}`)) {
          balance += ledger.credits;
          entry(`led_reverse_${terminal.id}`, terminal.id, "reverse", "kit_run_not_proven", ledger.reverse_tx, `led_debit_${terminal.id}`, terminal.result.gate.firstContact.reason);
        }
        return { status: 200, body: job.fixture.terminal };
      }
      return { status: 404, body: { error: { code: "not_found" } } };
    },
  };
}
