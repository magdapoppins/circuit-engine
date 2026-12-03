import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "@/lib/db";
import { buildSpec, type Spec } from "@/lib/driver/spec";
import { readKitJob } from "@/lib/kit/job";
import { runKit, type KitRun } from "@/lib/kit/kit";
import { fetchTyped } from "@/lib/keenable";
import { ensureCustomer, entries, grant } from "@/lib/ledger";
import { BASE, fakeCreem } from "./fake-creem";

vi.mock("@/lib/kit/kit", async (original) => ({ ...await original<typeof import("@/lib/kit/kit")>(), runKit: vi.fn() }));
vi.mock("@/lib/keenable", () => ({ fetchTyped: vi.fn() }));

const mpn = "ACM-1234";
const url = "https://manufacturer.example/acm-1234.pdf";
const file = { path: "DeviceX.h", content: "// draft" };
const admin = { "x-admin-key": "unit-test-operator" };
const globals = globalThis as { partsDeskDb?: Db; partsDeskPacks?: unknown };
let root: string;
let POST: typeof import("@/app/api/v1/kit/route").POST;

function spec(overrides: Partial<Spec> = {}): Spec {
  return {
    ...buildSpec({ mpn, datasheet_url: url, fetched_at: "2026-12-03T10:00:00Z" }, { agreed: new Map(), disputed: [] }),
    bus: "I2C",
    datasheet_revision: "Rev A",
    i2c_addresses: [0x48],
    protocol: "register_pointer",
    measurements: [{ id: "temperature", quantity: "temperature", unit: "°C", source: { register: 0 }, byte_offset: 0, n_bytes: 2, lsb_first: false, field_msb: 15, field_lsb: 0, signed: true, conversion: { linear: true, scale_numerator: 1, scale_denominator: 128, offset: 0 } }],
    worked_examples: [{ measurement_id: "temperature", raw: 3200, raw_hex: "0x0C80", expected_value: 25, unit: "°C", quote: "Table 1: 0C80 → 25 °C" }],
    ...overrides,
  };
}
function storeKit(driver = spec()) {
  const path = join(root, "kit", mpn);
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "base.json"), JSON.stringify({ mpn, spec: driver, files: [file], circuit_facts: null }));
}
const post = (key: string, body: unknown, headers: Record<string, string> = {}) =>
  POST(new Request("http://localhost/api/v1/kit", { method: "POST", headers: { "x-api-key": key, ...headers }, body: JSON.stringify(body) }));
const debitCount = (id: string) => entries(id).filter((entry) => entry.kind === "debit").length;
async function customer(suffix = "one", credits = 100) {
  const account = await ensureCustomer(`${suffix}@example.test`);
  if (credits) await grant(account.id, credits, `test-funding-${suffix}`);
  return account;
}
async function finish(response: Response) {
  expect(response.status).toBe(202);
  const { job } = await response.json() as { job: { id: string } };
  await vi.waitFor(() => expect(readKitJob(job.id)?.status).not.toBe("running"));
  return readKitJob(job.id)!;
}
async function reject(response: Response, reason: RegExp) {
  expect(response.status).toBe(422);
  expect(await response.json()).toEqual({ error: "not_eligible", reason: expect.stringMatching(reason), what_would_make_it_eligible: expect.stringMatching(/\S/) });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "kit-eligibility-"));
  vi.stubEnv("KIT_OUT_ROOT", root);
  vi.stubEnv("KIT_ADMIN_KEY", admin["x-admin-key"]);
  vi.stubEnv("DATABASE_PATH", join(root, "app.db"));
  vi.stubEnv("CREEM_API_KEY", "unit-test-creem");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  // The route opens the database when imported for its stale-job sweep.
  ({ POST } = await import("@/app/api/v1/kit/route"));
  vi.mocked(runKit).mockImplementation(async (part) => {
    const driver = spec();
    return { mpn: part, proven: false, facts: { driver, circuit: null }, evidence: { verdict: "not proven" } } as KitRun;
  });
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { force: true, recursive: true });
});

describe("stored kit example eligibility", () => {
  it.each<{ label: string; overrides: Partial<Spec>; reason: RegExp }>([
    { label: "no worked example", overrides: { worked_examples: [] }, reason: /no reproducible/i },
    { label: "an unreproducible example", overrides: { measurements: [] }, reason: /no reproducible/i },
  ])("rejects stored facts with $label without reading or debiting", async ({ overrides, reason }) => {
    const account = await customer();
    storeKit(spec(overrides));
    await reject(await post(account.api_key, { mpn }), reason);
    expect(runKit).not.toHaveBeenCalled();
    expect(debitCount(account.id)).toBe(0);
  });

  it("requires a reproduced printed CRC vector, not just CRC parameters or a mismatched output", async () => {
    const account = await customer();
    storeKit(spec({ protocol: "command", worked_examples: [], crc: { polynomial: 0x31, init: 0xff, xor_out: 0 } }));
    vi.mocked(fetchTyped).mockResolvedValue([{ url, structured: { examples: [] } }]);
    await reject(await post(account.api_key, { mpn }), /no reproducible/i);
    vi.mocked(fetchTyped).mockResolvedValue([{ url, structured: { examples: [{ input_hex: "0xBEEF", expected_hex: "0x00", quote: "BEEF → 00" }] } }]);
    await reject(await post(account.api_key, { mpn }), /no reproducible/i);
    expect(debitCount(account.id)).toBe(0);
    vi.mocked(fetchTyped).mockResolvedValue([{ url, structured: { examples: [{ input_hex: "0xBEEF", expected_hex: "0x92", quote: "BEEF → 92" }] } }]);
    await finish(await post(account.api_key, { mpn }));
    expect(debitCount(account.id)).toBe(1);
    expect(fetchTyped).toHaveBeenCalledTimes(4);
  });
});
