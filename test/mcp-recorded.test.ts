import { expect, test } from "vitest";
import { firstAckKit } from "../src/mcp/client";

// Trimmed from the Dec 3 TMP117 pass and flip-strap job recordings on the billed kit route.
// IDs and transaction references are placeholders. Keep only kit-derived evidence, not provider payloads.
const source = "https://ti.com/lit/ds/symlink/tmp117.pdf";
const id = "kit_0000000000000001";
const passVerdict = `proven against the datasheet in simulation, 2026-12-03: the generated driver reached the part at 0x48 on the generated circuit and decoded 11 datasheet examples (${source}). Circuit: draft; compiles in atopile and passes our datasheet-consistency checks.`;
const firstContactFailure = "the firmware talks to 0x48; on this circuit ADD0 = 3V3 selects 0x49, so nothing acknowledged";

function recording(proven: boolean) {
  const mutate = proven ? null : "flip-strap";
  const verdict = proven ? passVerdict : `not proven: first contact failed: ${firstContactFailure}`;
  return {
    job: {
      id, status: "done", mpn: "TMP117", mutate, proven, verdict, error: null,
      created_at: proven ? "2026-12-03T09:04:45.616Z" : "2026-12-03T09:04:47.665Z",
      finished_at: proven ? "2026-12-03T09:04:47.116Z" : "2026-12-03T09:04:49.137Z",
      result: {
        mpn: "TMP117", proven,
        facts: {
          driver: { source_url: source, datasheet_url: source, fetched_at: "2026-12-03T08:31:25.304Z", bus: "I2C", i2c_addresses: [72, 73, 74, 75] },
          circuit: { source_url: source, fetched_at: "2026-12-03T08:41:36.909Z" },
        },
        circuit: { source_url: source, straps: [{ pin: "ADD0", level: proven ? "GND" : "SUPPLY", source_url: source }] },
        driver: { files: [{ path: "DeviceX.h", content: "bool begin(TwoWire &wire = Wire, uint8_t address = 0x48);" }] },
        gate: {
          compile: { pass: true },
          checks: { pass: true, reason: "12 datasheet-consistency checks pass" },
          firstContact: { pass: proven, reason: proven ? "the example sketch reached the part at 0x48 (ADD0 = GND) on GPIO21/GPIO22 and read 2 byte(s) back" : firstContactFailure },
          examples: { pass: proven, total: 11, passed: proven ? 11 : 0 },
        },
        evidence: { verdict, datasheet_url: source, simulated: "The sensor, the I2C bus and the ESP32 core are emulated on the host; nothing ran on real silicon." },
      },
    },
    ledger: { credits: 1, debit_tx: "recorded-debit", reverse_tx: proven ? null : "recorded-reverse", reversed: !proven },
  };
}

test.each([true, false])("replays a recorded TMP117 terminal kit (proven=%s)", async (proven) => {
  const snapshot = recording(proven);
  const poll = `/api/v1/kit/${id}`;
  const fakeFetch: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/api/v1/kit" && init?.method === "POST") {
      expect(JSON.parse(String(init.body))).toEqual({ mpn: "TMP117", ...(proven ? {} : { mutate: "flip-strap" }) });
      return Response.json({ job: { id, status: "running", mpn: "TMP117", mutate: snapshot.job.mutate, created_at: snapshot.job.created_at }, ledger: { ...snapshot.ledger, reversed: false, reverse_tx: null }, poll }, { status: 202 });
    }
    expect(path).toBe(poll);
    expect(init?.method).toBe("GET");
    return Response.json(snapshot);
  };
  const outcome = await firstAckKit({ baseUrl: "https://firstack.example", apiKey: "fixture", fetch: fakeFetch, pollIntervalMs: 0 }, { mpn: "TMP117", ...(proven ? {} : { mutate: "flip-strap" }) });
  expect(outcome.isError).toBe(false);
  expect(outcome.text).toContain(snapshot.job.verdict);
  expect(outcome.data).toMatchObject({
    proven,
    files: snapshot.job.result.driver.files,
    circuit: snapshot.job.result.circuit,
    facts: { driver: { source_url: source, fetched_at: "2026-12-03T08:31:25.304Z" } },
    billing: snapshot.ledger,
  });
  expect(outcome.text).toMatch(proven ? /debit of 1 credit/i : /reversed/i);
});
