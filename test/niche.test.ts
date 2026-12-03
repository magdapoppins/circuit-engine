// Niche parts: values printed only in a figure, a single stated address, one worked example, contradicting examples.
import { describe, expect, it } from "vitest";
import type { ExampleResult } from "@/lib/driver/gate";
import type { Spec } from "@/lib/driver/spec";
import type { CircuitFacts } from "@/lib/kit/facts";
import { applicationPages, figureFallback, figureNote, missingKinds } from "@/lib/kit/figure";
import { fixedAddressFromText } from "@/lib/kit/fixedaddr";
import { exampleContradiction } from "@/lib/kit/kit";
import type { ChosenPage, VisionBackend } from "@/lib/reader/types";

const facts = (over: Partial<CircuitFacts> = {}): CircuitFacts => ({
  mpn: "ACM1", source_url: "https://example.test/acm1.pdf", fetched_at: "2026-12-03T00:00:00Z", package: "DFN-4",
  pins: [
    { number: "1", name: "SDA", role: "i2c_sda", tie: "external", function: "" },
    { number: "2", name: "SCL", role: "i2c_scl", tie: "external", function: "" },
    { number: "3", name: "VDD", role: "supply", tie: "supply", function: "" },
    { number: "4", name: "VSS", role: "ground", tie: "ground", function: "" },
  ],
  supply: [{ pin: "VDD", min_v: 1.1, max_v: 3.6, abs_max_v: null }],
  pullups_required: true, pullup_ohm: null, address_pins: [], address_table: [{ address: 0x44, straps: {}, variant: null }],
  decoupling: [], agreed: 10, disputed: [], ...over,
});

const config = { backend: "openai" as const, provider: "openai-compatible" as const, label: "fake", baseUrl: "http://fake", apiKey: "", models: ["a", "b"], concurrency: 4, readingsPerModel: 3, temperature: 0 };
const pages: ChosenPage[] = [{ n: 3, kinds: ["application"], score: 0, png: "/nonexistent.png" }];
/** One fake model; `answers[reading]` is what that reading says. */
const backend = (model: string, answers: Record<string, unknown>[]): VisionBackend => ({
  kind: "openai", label: "fake", model,
  read: async (_pages, _question, _schema, options) => ({ facts: answers[options?.reading ?? 0], usage: { prompt_tokens: 1000, completion_tokens: 100, seconds: 0 } }),
});
const cap = (value: string, page = 3) => ({ decoupling: [{ supply_pin_name: "VDD", stated: !!value, value, page: value ? page : 0, where: "Figure 2" }], i2c_pullup_ohm: 10_000, pullup_page: page });

describe("figure fallback for circuit facts", () => {
  it("asks only for what the text readings left empty", () => {
    expect(missingKinds(facts())).toEqual({ decoupling: ["VDD"], pullup: true });
    expect(missingKinds(facts({ decoupling: [{ pin: "VDD", farad: 1e-7 }], pullup_ohm: 4700 }))).toEqual({ decoupling: [], pullup: false });
    expect(missingKinds(facts({ pullups_required: false }))).toMatchObject({ pullup: false });
  });

  it("takes a value the readings agree on and records the figure as its source", async () => {
    const all = [cap("100nF"), cap("0.1 uF"), cap("100 nF")];
    const { facts: out, record } = await figureFallback(facts(), { config, pages, backends: [backend("a", all), backend("b", all)] });
    expect(out.decoupling).toHaveLength(1);
    expect(out.decoupling[0]).toMatchObject({ pin: "VDD", source: "figure on page 3 (image reading)" });
    expect(out.decoupling[0].farad).toBeCloseTo(1e-7, 12);
    expect(out.pullup_ohm).toBe(10_000);
    expect(out.pullup_source).toBe("figure on page 3 (image reading)");
    expect(record).toMatchObject({ asked: ["decoupling", "pullup"], pages: [3], readings: 6, failed_readings: 0 });
    expect(record!.facts.find((f) => f.kind === "decoupling")).toMatchObject({ pin: "VDD", votes: { for: 6, of: 6 } });
  });

  it("never replaces a value the text readings agreed on, and does not run when nothing is missing", async () => {
    const all = [cap("1uF"), cap("1uF"), cap("1uF")];
    const have = facts({ decoupling: [{ pin: "VDD", farad: 1e-7 }], pullup_ohm: 4700 });
    let calls = 0;
    const counting: VisionBackend = { ...backend("a", all), read: async () => { calls++; return { facts: all[0], usage: { prompt_tokens: 0, completion_tokens: 0, seconds: 0 } }; } };
    expect(await figureFallback(have, { config, pages, backends: [counting] })).toEqual({ facts: have, record: null });
    expect(calls).toBe(0);
    // Only the pull-up is missing: the capacitor the text agreed on stays, whatever the figure readings say.
    const partly = facts({ decoupling: [{ pin: "VDD", farad: 1e-7 }] });
    const pullupOnly: VisionBackend = { ...backend("a", all), read: async (_pages, question, schema) => {
      expect(question).not.toMatch(/decoupling|capacitor/i);
      expect(Object.keys(schema.properties as object).sort()).toEqual(["i2c_pullup_ohm", "pullup_page"]);
      return { facts: all[0], usage: { prompt_tokens: 0, completion_tokens: 0, seconds: 0 } };
    } };
    const { facts: out } = await figureFallback(partly, { config, pages, backends: [pullupOnly] });
    expect(out.decoupling).toEqual([{ pin: "VDD", farad: 1e-7 }]);
    expect(out.pullup_ohm).toBe(10_000);
  });

  it("leaves otherwise unanimous values empty if no reading cites a shown page", async () => {
    const uncited = [cap("100nF", 99), cap("0.1uF", 99), cap("100nF", 99)];
    const { facts: out, record } = await figureFallback(facts(), { config, pages, backends: [backend("a", uncited)] });
    expect(out.decoupling).toEqual([]);
    expect(out.pullup_ohm).toBeNull();
    expect(record?.facts).toEqual([]);
  });

  it("leaves the fact empty when the readings do not agree, and says so in the check", async () => {
    const split = [backend("a", [cap("100nF"), cap("100nF"), cap("1uF")]), backend("b", [cap("1uF"), cap(""), cap("")])];
    const { facts: out, record } = await figureFallback(facts(), { config, pages, backends: split });
    expect(out.decoupling).toEqual([]);
    expect(record!.unsettled.map((u) => u.fact)).toContain("decoupling VDD");
    expect(figureNote(record!, "VDD")).toMatch(/6 image readings of page 3 did not agree on one .*not guessed/);
    const none = [cap(""), cap(""), cap("")];
    const silent = await figureFallback(facts(), { config, pages, backends: [backend("a", none), backend("b", none)] });
    expect(silent.facts.decoupling).toEqual([]);
    expect(figureNote(silent.record!, "VDD")).toMatch(/the application circuit on page 3 prints none for it \(6 of 6 image readings\); not guessed/);
  });

  it("keeps the facts when every reading fails or no application page exists", async () => {
    const broken: VisionBackend = { kind: "openai", label: "fake", model: "a", read: async () => { throw new Error("503"); } };
    const failed = await figureFallback(facts(), { config, pages, backends: [broken] });
    expect(failed.facts.decoupling).toEqual([]);
    expect(failed.record!.skipped).toBe("every figure reading failed");
    expect((await figureFallback(facts(), { config, pages: [], backends: [broken] })).record!.skipped).toMatch(/no application-circuit page/);
  });

  it("chooses the pages the application sections are on", () => {
    const texts = ["Features\nI2C interface", "Electrical characteristics", "5 Typical Application\nFigure 2: Typical application circuit with 100 nF decoupling capacitor", "Package outline"];
    expect(applicationPages(texts)).toEqual([3]);
    expect(applicationPages(["nothing here", "nor here"])).toEqual([]);
  });
});

describe("a single fixed address stated in the text", () => {
  it("takes the one address the text states, with its page", () => {
    const result = fixedAddressFromText(["General description", "Slave address = 0x00 Opcode = 0x06\nSlave address = 0x66 MSByte opcode\nstarts at address 0x342C", "Slave address = 0x66 Opcode = 0x57"]);
    expect(result).toEqual({ found: { address: 0x66, page: 2, mentions: 2, source: "datasheet text, page 2 (stated address 0x66; unqualified, interpreted as 7-bit; no address table)" } });
    expect(fixedAddressFromText(["The sensor has a fixed I2C address 0x44."])).toMatchObject({ found: { address: 0x44, page: 1 } });
    expect(fixedAddressFromText(["The device address is 62h."])).toMatchObject({ found: { address: 0x62 } });
  });

  it("cannot judge when the text states none or several; it never picks", () => {
    expect(fixedAddressFromText(["Memory at address 0x2E2A", "register address 0x10 holds the result"])).toEqual({ cannot_judge: expect.stringMatching(/states no single bus address; not guessed/) });
    expect(fixedAddressFromText(["I2C address is 0x44", "I2C address is 0x45"])).toEqual({ cannot_judge: expect.stringMatching(/2 different addresses \(0x44, 0x45\); none chosen/) });
  });
});

describe("a printed example the agreed conversion contradicts", () => {
  const spec = { measurements: [{ id: "temperature", n_bytes: 1, field_msb: 7, field_lsb: 0, signed: true, conversion: { linear: true, scale_numerator: 1, scale_denominator: 1, offset: 0 } }] } as unknown as Spec;
  const example = (over: Partial<ExampleResult>): ExampleResult => ({ index: 0, measurement: "temperature", raw: "0xE6", began: true, read_ok: true, value: -26, expected: -25, tolerance: 0.125, pass: false, ...over });

  it("is named: the driver follows the conversion and the example does not", () => {
    expect(exampleContradiction(spec, [example({})])).toMatch(/raw 0xE6 = -25\) contradicts the conversion agreed from the same datasheet, which gives -26/);
  });

  it("is not claimed when the driver is simply wrong", () => {
    expect(exampleContradiction(spec, [example({ raw: "0x19", value: 26, expected: 25 })])).toBeUndefined();
    expect(exampleContradiction(spec, [example({ value: null })])).toBeUndefined();
  });
});
