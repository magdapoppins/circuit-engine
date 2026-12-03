import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { runStage, StageTimeout } from "@/lib/run-stage";
import type { HostResult } from "@/lib/driver/gate";
import { exampleFacts, identityFacts, measurementFacts, operationFacts, type Facts, type Spec } from "@/lib/driver/spec";
import { limiter, openaiBackend, parseJsonAnswer, readerConfig, VERDA_INFERENCE_URL } from "@/lib/reader/backend";
import { readerMode, readingWall, readStoredReading } from "@/lib/reader/index";
import { judgeMeasurement } from "@/lib/reader/judge";
import { choosePages, scorePage } from "@/lib/reader/pages";
import { pagesFor, QUESTIONS, questionSchema, readAnswer, withPages } from "@/lib/reader/questions";
import { STAND_IN_LABEL, type ChosenPage, type VisionBackend } from "@/lib/reader/types";
import { show, vote, voteCmp, type Reading } from "@/lib/reader/vote";

const measurement = (scale: number, extra: Record<string, unknown> = {}) => ({
  quantity: "temperature", unit: "C", register_address_hex: "0x00", command_code_hex: "", byte_offset: 0, n_bytes: 2, lsb_first: false,
  field_msb: 15, field_lsb: 0, signed: true, linear: true, scale_numerator: scale, scale_denominator: 1, offset: 0, formula: "T = raw * LSB", ...extra,
});
const example = (raw_hex: string, expected_value: number) => ({ quantity: "temperature", unit: "C", register_address_hex: "0x00", command_code_hex: "", raw_hex, expected_value, quote: "table" });
const examples = { worked_examples: [example("0x0C80", 25), example("0x3200", 100)] };
const reading = (id: string, source: "text" | "vision", passes: Record<string, Facts>): Reading => ({ id, source, passes: new Map(Object.entries(passes)) });

describe("page choice", () => {
  const filler = "Lorem ipsum dolor sit amet, a paragraph about packaging and tape and reel. ".repeat(6);
  const texts = Array.from({ length: 30 }, () => filler);
  texts[0] = `ACME123 digital sensor ${filler}`;
  texts[11] = `7.3 Feature\nThe conversion formula: T = raw x 0.0078125. Example: 0C80h is 25 °C, 3200h is 100 °C, FFF0h is -0.125 °C, 0001h\n${filler}`;
  texts[17] = `7.5.1 Serial Bus Address\nThe device address is selected by ADD0: GND 1001000, V+ 1001001. slave address table\n${filler}`;
  texts[21] = `7.6 Register Map\n00h R Temp_Result 8000h\n01h R/W Configuration 0220h\n02h R/W THigh 6000h reset value\n${filler}`;
  texts[2] = `Table of contents\n${Array.from({ length: 12 }, (_, i) => `7.${i} Register Map and slave address and formula ........ ${i}`).join("\n")}`;

  it("finds the pages that carry facts and skips the table of contents", () => {
    const chosen = choosePages(texts, 6).map((p) => p.n);
    expect(chosen).toEqual(expect.arrayContaining([1, 12, 18, 22]));
    expect(chosen).not.toContain(3);
    expect(chosen.length).toBeLessThanOrEqual(6);
  });

  it("labels a page by its strongest kind", () => {
    const chosen = choosePages(texts, 6);
    expect(chosen.find((p) => p.n === 22)?.kinds[0]).toBe("register_map");
    expect(chosen.find((p) => p.n === 18)?.kinds[0]).toBe("address");
    expect(scorePage(texts[21]).register_map).toBeGreaterThan(scorePage(texts[11]).register_map);
  });

  it("reads a short document whole and a document without a text layer from the front", () => {
    expect(choosePages(texts.slice(0, 5), 12).map((p) => p.n)).toEqual([1, 2, 3, 4, 5]);
    expect(choosePages(Array.from({ length: 20 }, () => ""), 4).map((p) => p.n)).toEqual([1, 2, 3, 4]);
  });
});

describe("questions", () => {
  it("adds a page and a pointer to every list entry and _pages for single values", () => {
    const question = QUESTIONS.find((q) => q.id === "convert")!;
    const schema = questionSchema(question, 0) as { properties: Record<string, { properties: Record<string, { items?: { properties: Record<string, unknown>; required: string[] } }> }> };
    const items = schema.properties.measurements.properties.measurements.items!;
    expect(items.properties).toHaveProperty("page");
    expect(items.required).toEqual(expect.arrayContaining(["page", "where", "scale_numerator"]));
    const identity = withPages({ type: "object", properties: { bus: { type: "string" }, list: { type: "array", items: { type: "object", properties: { a: { type: "string" } }, required: ["a"] } } } }) as { properties: Record<string, { properties?: Record<string, unknown> }> };
    expect(Object.keys(identity.properties._pages.properties!)).toEqual(["bus"]);
  });

  it("gives every reading a different request", () => {
    const question = QUESTIONS.find((q) => q.id === "bus")!;
    expect(JSON.stringify(questionSchema(question, 0))).not.toBe(JSON.stringify(questionSchema(question, 1)));
    const pages: ChosenPage[] = [1, 5, 9, 12].map((n) => ({ n, kinds: n === 5 ? ["address"] : n === 9 ? ["timing"] : ["other"], score: 10, png: `/p${n}.png` }));
    expect(pagesFor(question, pages, 0).map((p) => p.n)).not.toEqual(pagesFor(question, pages, 1).map((p) => p.n));
    expect(pagesFor(question, pages, 0).map((p) => p.n).sort((a, b) => a - b)).toEqual([1, 5, 9]);
  });

  it("flattens an answer with the text pipeline's own functions and keeps where each fact was read", () => {
    const question = QUESTIONS.find((q) => q.id === "bus")!;
    const answer = {
      identity: { manufacturer: "Acme", bus: "I2C", i2c_addresses_hex: ["0x48", "0x49"], register_width_bits: 16, multi_byte_lsb_first: false, supply_min_v: 1.8, supply_max_v: 0, _pages: { bus: 1, i2c_addresses_hex: 5, supply_min_v: 1, supply_max_v: 0, manufacturer: 77 } },
      operation: { power_up_ms: 2, conversion_time_ms: 15.5, start_writes: [], crc: { present: false, polynomial_hex: "", init_hex: "", xor_out_hex: "" }, _pages: { power_up_ms: 9, conversion_time_ms: 9, crc: 9 } },
    };
    const read = readAnswer(question, answer, [1, 5, 9]);
    const identity = read.get("identity")!;
    expect(identity.facts.get("addr:0x48")?.cmp).toBe("present");
    expect(identity.where.get("addr:0x48")?.page).toBe(5);
    expect(identity.where.get("addr_default")?.page).toBe(5);
    // Found on no page by the reading's own account: not a reading. A page that was not shown: no page.
    expect(identity.facts.has("supply_max_v")).toBe(false);
    expect(identity.where.has("manufacturer")).toBe(false);
    expect(read.get("operation")!.where.get("conversion_time_ms")?.page).toBe(9);
    expect(read.has("circuit.bus")).toBe(false);
  });
});

describe("vote", () => {
  const m = (scale: number, extra?: Record<string, unknown>) => measurementFacts({ measurements: [measurement(scale, extra)] });
  it("settles on a value most readings give", () => {
    const votes = vote([reading("a#1", "vision", { measurements: m(0.0078125) }), reading("a#2", "vision", { measurements: m(0.0078125) }), reading("a#3", "vision", { measurements: m(0.0625) })], ["measurements"]);
    expect(votes[0].winner?.supporters).toEqual(["a#1", "a#2"]);
    expect(votes[0].contested).toBe(true);
  });

  it("does not let three vision readings outvote two text readings that agree with each other", () => {
    const votes = vote(
      [reading("text#1", "text", { measurements: m(0.0625) }), reading("text#2", "text", { measurements: m(0.0625) }), ...[1, 2, 3].map((n) => reading(`v#${n}`, "vision", { measurements: m(0.0078125) }))],
      ["measurements"],
    );
    expect(votes[0].winner).toBeNull();
    expect(votes[0].candidates.map((c) => c.supporters.length)).toEqual([3, 2]);
  });

  it("leaves a fact one reading saw unsettled", () => {
    const votes = vote([reading("a#1", "vision", { measurements: m(1) }), reading("a#2", "vision", {})], ["measurements"]);
    expect(votes[0].winner).toBeNull();
    expect(votes[0].contested).toBe(false);
  });

  it("compares a scale in the base unit: 0.01 mV per LSB is 0.00001 V per LSB", () => {
    const millivolt = [...m(0.01, { unit: "mV" }).values()][0];
    const volt = [...m(0.00001, { unit: "V" }).values()][0];
    expect(millivolt.cmp).not.toBe(volt.cmp);
    expect(voteCmp(millivolt)).toBe(voteCmp(volt));
  });

  it("does not equate numerically identical scales in different base units", () => {
    const volt = [...m(0.00001, { unit: "V" }).values()][0];
    const milliamp = [...m(0.01, { unit: "mA" }).values()][0];
    expect(voteCmp(volt)).not.toBe(voteCmp(milliamp));
    expect(show(volt.key, voteCmp(volt))).not.toBe(show(milliamp.key, voteCmp(milliamp)));
    expect(show(volt.key, "2|false|15|0|true|lin:0.00001:0")).toContain("x 0.00001 + 0");
  });

  it("names the page most supporters of the kept value point at", () => {
    const at = (page: number) => new Map([["measurements", new Map([["meas:reg0x00@0", { page, pointer: "Table 1" }]])]]);
    const votes = vote(
      [{ ...reading("a#1", "vision", { measurements: m(1) }), where: at(13) }, { ...reading("a#2", "vision", { measurements: m(1) }), where: at(13) }, { ...reading("a#3", "vision", { measurements: m(2) }), where: at(40) }],
      ["measurements"],
    );
    expect(votes[0].page).toBe(13);
  });
});

/** A stand-in for the host gate: "decodes" each example with the spec's own conversion, as a correct driver would. */
const fakeHost = async (_dir: string, spec: Spec): Promise<HostResult> => ({
  built: true,
  completed: true,
  checks: [],
  log: "",
  seconds: 0,
  examples: spec.worked_examples.map((e, index) => {
    const m = spec.measurements.find((x) => x.id === e.measurement_id)!;
    const raw = m.signed && e.raw >= 2 ** (8 * m.n_bytes - 1) ? e.raw - 2 ** (8 * m.n_bytes) : e.raw;
    const value = m.conversion.linear ? (raw * m.conversion.scale_numerator) / m.conversion.scale_denominator + m.conversion.offset : NaN;
    return { index, measurement: m.id, raw: e.raw_hex, began: true, read_ok: true, value, expected: e.expected_value, tolerance: 0.01, pass: Math.abs(value - e.expected_value) <= 0.01 };
  }),
});
const fourFiles = async () => ["DeviceX.h", "DeviceX.cpp", "examples/Basic/Basic.ino", "README.md"].map((path) => `=== FILE: ${path} ===\n// ${path}\n=== END FILE ===`).join("\n");

describe("the run as judge", () => {
  const meta = { mpn: "ACME123", datasheet_url: "https://example.com/acme123.pdf", fetched_at: "2026-12-03T00:00:00Z" };
  const settled = () => {
    const agreed = new Map<string, unknown>();
    for (const facts of [identityFacts({ bus: "I2C", i2c_addresses_hex: ["0x48"], register_width_bits: 16 }), exampleFacts(examples)]) for (const [key, fact] of facts) agreed.set(key, fact.value);
    return agreed;
  };
  const candidate = (scale: number, supporters: string[], extra?: Record<string, unknown>) => {
    const fact = [...measurementFacts({ measurements: [measurement(scale, extra)] }).values()][0];
    return { cmp: voteCmp(fact), value: fact.value, supporters };
  };
  const deps = { generate: fourFiles, workDir: mkdtempSync(join(tmpdir(), "reader-judge-")), host: fakeHost };

  it("keeps the candidate whose driver reproduces the datasheet's worked examples, even against the majority", async () => {
    const wrong = candidate(0.0625, ["text#1", "text#2", "v#3"]);
    const right = candidate(0.0078125, ["v#1", "v#2"]);
    const outcome = await judgeMeasurement(meta, settled(), "meas:reg0x00@0", [wrong, right], deps);
    expect(outcome.settled_by).toBe("run");
    expect(outcome.winner).toBe(right);
    expect(outcome.decided_by).toContain("raw 0x0C80 = 25 C");
    expect(outcome.runs.map((r) => r.verdict)).toEqual(["fails", "reproduces"]);
  });

  it("stays unsettled when no candidate reproduces the examples, or when there is no example to run", async () => {
    const none = await judgeMeasurement(meta, settled(), "meas:reg0x00@0", [candidate(0.0625, ["a"]), candidate(0.5, ["b"])], deps);
    expect(none.settled_by).toBe("unsettled");
    expect(none.winner).toBeNull();
    const bare = new Map([...settled()].filter(([key]) => !key.startsWith("ex:")));
    const noExample = await judgeMeasurement(meta, bare, "meas:reg0x00@0", [candidate(0.0078125, ["a"]), candidate(0.5, ["b"])], deps);
    expect(noExample.settled_by).toBe("unsettled");
    expect(noExample.decided_by).toContain("no agreed worked example");
  });

  it("does not call it a run verdict when the examples cannot tell two candidates apart", async () => {
    // Both examples are positive: signed and unsigned decode them alike.
    const tie = await judgeMeasurement(meta, settled(), "meas:reg0x00@0", [candidate(0.0078125, ["a", "b"]), candidate(0.0078125, ["c"], { signed: false })], deps);
    expect(tie.winner).toBeNull();
    expect(tie.settled_by).toBe("unsettled");
  });
});

describe("backends", () => {
  it("defaults to the stand-in, and to the OpenAI-compatible endpoint as soon as a key or URL is set", () => {
    const standIn = readerConfig({});
    expect(standIn.backend).toBe("cli");
    expect(standIn.label).toBe(STAND_IN_LABEL);
    expect(standIn.provider).toBe("stand-in");
    expect(readerConfig({ READER_GPU: "8x H200" }).gpu).toBeUndefined();
    const verda = readerConfig({ VERDA_INFERENCE_API_KEY: "k" });
    expect([verda.backend, verda.baseUrl, verda.provider, verda.concurrency]).toEqual(["openai", VERDA_INFERENCE_URL, "verda-inference", 16]);
    expect(verda.models).toEqual(["kimi-k3-1-pro", "glm-5-4"]);
    const box = readerConfig({ READER_BASE_URL: "http://10.0.0.5:8000/v1/", READER_MODELS: "qwen-vl, ocr-small", READER_CONCURRENCY: "64", READER_PROVIDER: "verda-gpu", READER_GPU: "1x H200" });
    expect([box.baseUrl, box.provider, box.concurrency, box.gpu]).toEqual(["http://10.0.0.5:8000/v1", "verda-gpu", 64, "1x H200"]);
    expect(box.models).toEqual(["qwen-vl", "ocr-small"]);
    expect(readerMode({})).toBe("text");
    expect(readerMode({ READER: "Both" })).toBe("both");
  });

  it("finds the JSON object in an answer", () => {
    expect(parseJsonAnswer('Here you go:\n```json\n{"a": 1}\n```')).toEqual({ a: 1 });
    expect(parseJsonAnswer('{"a": {"b": 2}} trailing')).toEqual({ a: { b: 2 } });
    expect(() => parseJsonAnswer("no object")).toThrow();
  });

  it("runs at most the configured number of readings at once", async () => {
    const limit = limiter(3);
    let active = 0;
    let peak = 0;
    await Promise.all(Array.from({ length: 12 }, () => limit(async () => {
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
    })));
    expect(peak).toBe(3);
  });

  it("retries a transient vision response without counting it as another vote", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "retry-after": "0" } }))
      .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: '{"bus":"I2C"}' } }] }));
    const backend = openaiBackend(readerConfig({ VERDA_INFERENCE_API_KEY: "fixture" }), "fixture", { fetcher });
    await expect(backend.read([], "Read the bus", {})).resolves.toMatchObject({ facts: { bus: "I2C" } });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("aborts an in-flight vision request when its enclosing kit stage expires", async () => {
    const fetcher = vi.fn<typeof fetch>(() => new Promise<never>(() => {}));
    const backend = openaiBackend(readerConfig({ VERDA_INFERENCE_API_KEY: "fixture" }), "fixture", { fetcher });
    await expect(runStage("read application figures", 20, () => backend.read([], "Read the bus", {}))).rejects.toBeInstanceOf(StageTimeout);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("speaks OpenAI chat completions with the page images as data URLs (local fake server)", async () => {
    const seen: { auth?: string; body: Record<string, unknown> }[] = [];
    const server = createServer((request, response) => {
      let raw = "";
      request.on("data", (chunk) => (raw += chunk));
      request.on("end", () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        seen.push({ auth: request.headers.authorization, body });
        response.setHeader("content-type", "application/json");
        // Like a server without structured output: refuses response_format once.
        if (body.response_format) {
          response.statusCode = 400;
          response.end(JSON.stringify({ error: { message: "response_format is not supported" } }));
          return;
        }
        response.end(JSON.stringify({ choices: [{ message: { content: '```json\n{"identity": {"bus": "I2C"}}\n```' } }], usage: { prompt_tokens: 2100, completion_tokens: 40, prompt_tokens_details: { image_tokens: 1800 } } }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const dir = mkdtempSync(join(tmpdir(), "reader-png-"));
      const png = join(dir, "page-007.png");
      writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
      const config = readerConfig({ READER_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, READER_API_KEY: "test-key", READER_MODELS: "kimi-k3-1-pro" });
      const backend = openaiBackend(config, "kimi-k3-1-pro", { env: {} });
      const first = await backend.read([{ n: 7, png }], "What bus?", { type: "object" });
      expect(first.facts).toEqual({ identity: { bus: "I2C" } });
      expect(first.usage).toMatchObject({ prompt_tokens: 2100, completion_tokens: 40, image_tokens: 1800 });
      await backend.read([{ n: 7, png }], "What bus?", { type: "object" });
      // Refused once, asked again without the field, and not offered to this server again.
      expect(seen.map((s) => "response_format" in s.body)).toEqual([true, false, false]);
      expect(seen[0].body.max_tokens).toBe(12_000);
      const small = openaiBackend(config, "kimi-k3-1-pro", { env: { READER_MAX_TOKENS: "4096" } });
      await small.read([{ n: 7, png }], "What bus?", { type: "object" });
      expect(seen.slice(-2).map((s) => s.body.max_tokens)).toEqual([4096, 4096]);
      expect(seen[0].auth).toBe("Bearer test-key");
      const body = seen[1].body as { model: string; temperature: number; reasoning_effort?: string; messages: { content: unknown }[] };
      expect([body.model, body.reasoning_effort]).toEqual(["kimi-k3-1-pro", "low"]);
      expect(body.temperature).toBeGreaterThan(0);
      const parts = body.messages[1].content as { type: string; text?: string; image_url?: { url: string } }[];
      expect(parts.find((p) => p.type === "image_url")?.image_url?.url).toBe(`data:image/png;base64,${Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64")}`);
      expect(parts.some((p) => p.text === "Page 7:")).toBe(true);
    } finally {
      server.close();
    }
  });
});

describe("the wall end to end (fake vision backend, fake gate)", () => {
  const pages: ChosenPage[] = [
    { n: 1, kinds: ["front"], score: 5, png: "/nowhere/page-001.png" },
    { n: 13, kinds: ["examples", "formula"], score: 40, png: "/nowhere/page-013.png" },
    { n: 21, kinds: ["address"], score: 30, png: "/nowhere/page-021.png" },
    { n: 25, kinds: ["register_map"], score: 60, png: "/nowhere/page-025.png" },
  ];
  /** Vision readings: all see 0.0078125 C per LSB on page 13 and the examples; the third reading misreads the address. */
  const fake = (calls: string[]): VisionBackend => ({
    kind: "cli",
    label: STAND_IN_LABEL,
    model: "fake-vlm",
    async read(pageImages, _question, schema, options) {
      const keys = Object.keys((schema as { properties: Record<string, unknown> }).properties);
      calls.push(`${keys.join("+")}@${pageImages.map((p) => p.n).join(",")}`);
      const facts: Record<string, unknown> = {};
      if (keys.includes("identity")) facts.identity = { bus: "I2C", i2c_addresses_hex: [options?.reading === 2 ? "0x49" : "0x48"], register_width_bits: 16, multi_byte_lsb_first: false, _pages: { bus: 1, i2c_addresses_hex: 21, register_width_bits: 21, multi_byte_lsb_first: 21 } };
      if (keys.includes("operation")) facts.operation = { power_up_ms: 2, conversion_time_ms: 16, start_writes: [], crc: { present: false, polynomial_hex: "", init_hex: "", xor_out_hex: "" }, _pages: { power_up_ms: 1, conversion_time_ms: 1, crc: 21 } };
      if (keys.includes("measurements")) facts.measurements = { measurements: [{ ...measurement(0.0078125), page: 13, where: "Table 7-1 header" }] };
      if (keys.includes("examples")) facts.examples = { worked_examples: examples.worked_examples.map((e) => ({ ...e, page: 13, where: "Table 7-1" })) };
      return { facts, usage: { prompt_tokens: 3000, completion_tokens: 200, seconds: 0.01 } };
    },
  });
  /** Text readings: both took 0.0625 C per LSB (the wrong conversion two text readings agree on). */
  const textRuns = {
    identity: [1, 2].map(() => identityFacts({ bus: "I2C", i2c_addresses_hex: ["0x48"], register_width_bits: 16 })),
    operation: [1, 2].map(() => operationFacts({ power_up_ms: 2, conversion_time_ms: 16, start_writes: [], crc: { present: false } })),
    measurements: [1, 2].map(() => measurementFacts({ measurements: [measurement(0.0625)] })),
    examples: [1, 2].map(() => exampleFacts(examples)),
  };

  it("votes, sends the disputed decode to the run, and returns facts with pages but no page text", async () => {
    const root = mkdtempSync(join(tmpdir(), "reader-wall-"));
    const calls: string[] = [];
    const config = { ...readerConfig({}), readingsPerModel: 3, models: ["fake-vlm"] };
    const input = { mpn: "ACME123", url: "https://example.com/acme123.pdf", mode: "both" as const, textRuns, config, backends: [fake(calls)], pages: { pdf: { sha256: "ab".repeat(32), pages: 50 }, pages }, root, generate: fourFiles, judgeHost: fakeHost };
    const wall = await readingWall(input);
    const fact = (name: string) => wall.block.facts.find((f) => f.name === name)!;

    expect(wall.block.backend).toBe(STAND_IN_LABEL);
    expect(wall.block.readings).toBe(3);
    expect(wall.block.stats.requests).toBe(12);
    expect(calls.filter((c) => c.startsWith("measurements") || c.startsWith("examples")).every((c) => c.includes("13"))).toBe(true);

    // 3 vision readings say 0.0078125, 2 text readings say 0.0625: a dispute, settled by the run on the examples.
    const decode = fact("meas:reg0x00@0");
    expect(decode.settled_by).toBe("run");
    expect(decode.value).toContain("0.007813");
    expect(decode.decided_by).toContain("raw 0x0C80 = 25 C");
    expect(decode.page).toBe(13);
    expect(decode.candidates?.map((c) => c.run?.verdict)).toEqual(["reproduces", "fails"]);
    const spec = wall.agreement.agreed.get("meas:reg0x00@0") as { conversion: { scale_numerator: number } };
    expect(spec.conversion.scale_numerator).toBe(0.0078125);

    // The address one vision reading got wrong is outvoted; the page it was read on is in the grid as "differs".
    expect(fact("addr_default")).toMatchObject({ value: "0x48", settled_by: "vote", votes: { for: 4, of: 5 }, page: 21 });
    expect(wall.block.grid.find((c) => c.reading === "fake-vlm#3" && c.page === 21)?.state).toBe("differs");
    expect(wall.block.grid.find((c) => c.reading === "fake-vlm#1" && c.page === 21)?.state).toBe("agrees");
    expect(wall.block.grid).toHaveLength(12);
    expect(wall.block.blocking).toEqual([]);

    // What a customer can be given: no pointer text, no quotes, no image paths.
    const served = JSON.stringify(wall.block);
    expect(served).not.toContain("Table 7-1");
    expect(served).not.toContain(".png");
    expect(readStoredReading("ACME123", root)?.readings).toBe(3);

    // A second run reads nothing again: every request comes from the cache.
    const again = await readingWall({ ...input, backends: [fake(calls)] });
    expect(again.block.stats.cached_requests).toBe(12);
    expect(calls).toHaveLength(12);
  });

  it("without a run, the disputed decode stays unsettled and blocks", async () => {
    const root = mkdtempSync(join(tmpdir(), "reader-wall-"));
    const config = { ...readerConfig({}), readingsPerModel: 2, models: ["fake-vlm"] };
    const wall = await readingWall({ mpn: "ACME123", url: "https://example.com/acme123.pdf", mode: "both", textRuns, config, backends: [fake([])], pages: { pdf: { sha256: "cd".repeat(32), pages: 50 }, pages }, root, judge: false });
    const decode = wall.block.facts.find((f) => f.name === "meas:reg0x00@0")!;
    expect(decode.settled_by).toBe("unsettled");
    expect(decode.value).toBeNull();
    expect(wall.block.blocking).toContain("meas:reg0x00@0");
    expect(wall.agreement.agreed.has("meas:reg0x00@0")).toBe(false);
    expect(wall.agreement.disputed.find((d) => d.key === "meas:reg0x00@0")?.seen).toHaveLength(4);
  });
});

describe("details found while measuring", () => {
  it("parses an answer that goes on after the object, braces included", () => {
    expect(parseJsonAnswer('{"a": "x}y", "b": {"c": 1}}\n\nNote: {this} is commentary')).toEqual({ a: "x}y", b: { c: 1 } });
    expect(() => parseJsonAnswer('{"a": 1')).toThrow();
  });

  it("drops a worked example that most readings of the same register leave out", () => {
    const withMode2 = exampleFacts({ worked_examples: [example("0x0C80", 25), example("0x0C80", 50)] });
    const plain = exampleFacts({ worked_examples: [example("0x0C80", 25)] });
    const votes = vote([reading("text#1", "text", { examples: withMode2 }), reading("text#2", "text", { examples: withMode2 }), ...[1, 2, 3].map((n) => reading(`v#${n}`, "vision", { examples: plain }))], ["examples"]);
    expect(votes.find((v) => v.key.endsWith("|25"))?.winner?.supporters).toHaveLength(5);
    expect(votes.find((v) => v.key.endsWith("|50"))?.winner).toBeNull();
  });

  it("does not take a command table without a duration column as 'immediate'", () => {
    const question = QUESTIONS.find((q) => q.id === "map")!;
    const read = readAnswer(question, { map: { registers: [], commands: [{ name: "measure", code_hex: "0xFD", response_bytes: 6, max_duration_ms: 0, page: 12, where: "Table 7" }] } }, [12]);
    expect(read.get("map")!.facts.has("cmd:FD")).toBe(true);
    expect(read.get("map")!.facts.has("cmd:FD:duration")).toBe(false);
  });
});

describe("start writes", () => {
  it("'no start write' loses to the readings that name one", () => {
    const none = operationFacts({ start_writes: [] });
    const write = operationFacts({ start_writes: [{ register_address_hex: "0x00", mask_hex: "0x01", value_hex: "0x00", purpose: "leave shutdown" }] });
    const votes = vote([reading("text#1", "text", { operation: none }), reading("v#1", "vision", { operation: none }), ...[2, 3, 4].map((n) => reading(`v#${n}`, "vision", { operation: write }))], ["operation"]);
    expect(votes.find((v) => v.key === "start:none")?.winner).toBeNull();
    expect(votes.find((v) => v.key === "start:0x00:0x01:0x00")?.winner?.supporters).toHaveLength(3);
  });
});
