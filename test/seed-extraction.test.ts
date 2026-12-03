import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { extractSpec } from "@/lib/driver/extract";
import { fetchTyped, search } from "@/lib/keenable";
import { factsRefusal } from "@/lib/kit/eligibility";

vi.mock("@/lib/keenable", () => ({ fetchTyped: vi.fn(), search: vi.fn() }));
vi.mock("@/lib/kit/kit", () => ({ normaliseMpn: (mpn: string) => mpn }));

const mpn = "BH1750";
const url = "https://manufacturer.example/light-sensor.pdf";
// Synthetic direct-read records, shaped like the orphan illuminance evidence, not datasheet data.
const source = { register_address_hex: "", command_code_hex: "" };
const measurement = {
  ...source, quantity: "illuminance", unit: "lx", byte_offset: 0, n_bytes: 2,
  lsb_first: false, field_msb: 15, field_lsb: 0, signed: false,
  linear: true, scale_numerator: 1, scale_denominator: 2, offset: 0, formula: "raw / 2",
};
const prose = { ...measurement, linear: false, formula: "divide the output by the conversion factor" };
const workedExamples = ["0x0018", "0x0030", "0x0060"].map((raw_hex, i) => ({
  ...source, quantity: "illuminance", unit: "lx", raw_hex, expected_value: 12 * 2 ** i,
  quote: `Synthetic worked example ${i + 1}`,
}));

type Reading = Partial<typeof measurement> | null;

async function extract(readings: Reading[], examples = [workedExamples, workedExamples]) {
  const measurementPrompts: string[] = [];
  let exampleRun = 0;
  vi.mocked(fetchTyped).mockImplementation(async (_urls, schema) => {
    const properties = schema.properties as Record<string, unknown>;
    if ("measurements" in properties) {
      const reading = readings[measurementPrompts.length];
      measurementPrompts.push(String(schema.description));
      return reading === undefined ? [] : [{ url, structured: { measurements: reading ? [reading] : [] } }];
    }
    if ("worked_examples" in properties) return [{ url, structured: { worked_examples: examples[exampleRun++] ?? [] } }];
    if ("registers" in properties) return [{ url, structured: { commands: [{ code_hex: "0x10", response_bytes: 0 }] } }];
    if ("crc" in properties) return [{ url, structured: { crc: { present: false }, start_writes: [] } }];
    if ("bus" in properties) return [{ url, structured: { bus: "I2C", i2c_addresses_hex: ["0x23"] } }];
    throw new Error("Unexpected extraction schema");
  });
  const pending = extractSpec(mpn, { datasheetUrl: url });
  await vi.runAllTimersAsync();
  const result = await pending;
  expect(search).not.toHaveBeenCalled();
  expect(result.spec).not.toBeNull();
  return { ...result, spec: result.spec!, measurementPrompts };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubEnv("READER", "text");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("independent measurement re-read for agreed numeric examples", () => {
  it("keeps examples when the targeted fourth reading agrees with the third", async () => {
    const { spec, runs_per_pass, measurementPrompts } = await extract([null, prose, measurement, measurement]);
    expect(runs_per_pass.measurements).toBe(4);
    expect(measurementPrompts[3]).toMatch(/reading 4.*printed transfer function.*worked-conversion expressions.*read directly without a command byte.*exact scale.*Do not infer missing values or fit examples.*Omit unknowns/);
    expect(measurementPrompts[3]).not.toMatch(/illuminance|0x0018|raw \/ 2/);
    expect(spec.measurements).toMatchObject([{ id: "illuminance", source: { command: [] }, conversion: { linear: true, scale_numerator: 1, scale_denominator: 2 } }]);
    expect(spec.worked_examples.map(({ raw, expected_value }) => [raw, expected_value])).toEqual([[24, 12], [48, 24], [96, 48]]);
    expect(await factsRefusal(spec)).toBeNull();
  });

  it("leaves examples unattached after a conflicting fourth reading and explains why", async () => {
    const { spec, runs_per_pass } = await extract([null, prose, measurement, { ...measurement, scale_denominator: 3 }]);
    expect(runs_per_pass.measurements).toBe(4);
    expect(spec.measurements).toEqual([]);
    expect(spec.worked_examples).toEqual([]);
    expect(spec.disputed.filter(({ key }) => key.startsWith("ex:"))).toHaveLength(3);
    expect(await factsRefusal(spec)).toEqual({
      error: "not_eligible",
      reason: "Worked numeric examples were found in the datasheet, but there was no single agreed measurement to attach them to.",
      what_would_make_it_eligible: expect.stringMatching(/measurement and its conversion/),
    });
  });

  it("does not re-read when examples are reported but never agree", async () => {
    const { spec, runs_per_pass } = await extract([null, prose, measurement], [workedExamples, []]);
    expect(runs_per_pass.measurements).toBe(3);
    expect(spec.worked_examples).toEqual([]);
    expect(await factsRefusal(spec)).toMatchObject({
      reason: "No reproducible worked numeric or CRC example was found in the datasheet.",
    });
  });

  it("does not re-read when the third measurement reading already found agreement", async () => {
    const { spec, runs_per_pass } = await extract([prose, measurement, measurement]);
    expect(runs_per_pass.measurements).toBe(3);
    expect(spec.worked_examples).toHaveLength(3);
  });

  it("does not re-read after the existing fourth request was attempted but returned no record", async () => {
    const { spec, runs_per_pass, measurementPrompts } = await extract([null, { ...prose, command_code_hex: "0x10" }, measurement]);
    expect(runs_per_pass.measurements).toBe(4);
    expect(measurementPrompts[3]).toContain("Make sure to cover");
    expect(spec.worked_examples).toEqual([]);
  });
});
