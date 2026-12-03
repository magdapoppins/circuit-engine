import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ProviderAttribution } from "../src/components/firstack/ProviderAttribution";
import { recordedReaderFor } from "../src/lib/kit/provenance";
import { normalizeRun, normalizeStored } from "../src/lib/ui/kitClient";

const tmp117Url = "https://ti.com/lit/ds/symlink/tmp117.pdf";

const recordings = [
  ["INA219", "https://ti.com/lit/ds/symlink/ina219.pdf", 626.4, 372750],
  ["OPT4001", "https://ti.com/lit/ds/symlink/opt4001.pdf", 382.2, 397237],
  ["SHT40", "https://sensirion.com/media/documents/33FD6951/6555C40E/Sensirion_Datasheet_SHT4x.pdf", 172.4, 308848],
  ["TMP117", tmp117Url, 143.8, 442505],
] as const;

describe("recorded reader receipts", () => {
  it.each(recordings)("returns only the receipt fields for %s", (mpn, source_url, seconds, tokens) => {
    expect(recordedReaderFor(mpn, source_url)).toEqual({
      provider: "Verda",
      mode: "recorded",
      href: "/reader",
      models: ["kimi-k3-1-pro", "glm-5-4"],
      source_url,
      seconds,
      tokens,
    });
  });

  it("requires both the exact part number and the exact manufacturer URL", () => {
    expect(recordedReaderFor("TMP117", undefined)).toBeUndefined();
    expect(recordedReaderFor("TMP117", `${tmp117Url}?rev=1`)).toBeUndefined();
    expect(recordedReaderFor("TMP117", "https://www.ti.com/lit/ds/symlink/tmp117.pdf")).toBeUndefined();
    expect(recordedReaderFor("INA219", tmp117Url)).toBeUndefined();
    expect(recordedReaderFor("tmp117", tmp117Url)).toBeUndefined();
    expect(recordedReaderFor("TMP1075", tmp117Url)).toBeUndefined();
  });
});

describe("kit client provenance", () => {
  it("keeps receipts in both completed and stored kits", () => {
    const provenance = {
      generator: { provider: "verda", model: "response-model", seconds: 2, tokens_in: 30, tokens_out: 20, tokens: 50 },
      reader: recordedReaderFor("TMP117", tmp117Url),
    };
    expect(normalizeRun({ job: { status: "done", result: { provenance } } }).provenance).toEqual(provenance);
    expect(normalizeStored({ kit: { provenance } })?.provenance).toEqual(provenance);
  });

  it("does not infer legacy attribution or trust links outside /reader", () => {
    expect(normalizeStored({ kit: { driver: { evidence: { llm_command: "verda" } } } })?.provenance).toBeUndefined();
    const reader = { ...recordedReaderFor("TMP117", tmp117Url), href: "not-the-reader" };
    expect(normalizeRun({ provenance: { reader, generator: { model: "test-model" } } }).provenance).toBeUndefined();
  });
});

describe("provider attribution", () => {
  it("renders separate generator credit and a link to the matching recording", () => {
    const html = renderToStaticMarkup(createElement(ProviderAttribution, { part: "TMP117", provenance: {
      generator: { provider: "verda", model: "deepseek-4-1-flash-1017", seconds: 12 },
      reader: recordedReaderFor("TMP117", tmp117Url),
    } }));

    expect(html).toContain("Driver written by: DeepSeek V4.1 Flash 1017 on Verda");
    expect(html).toContain('href="/reader?part=TMP117"');
    expect(html).toContain('>Datasheet figures read by: Verda (recorded)</a>');
  });

  it("credits the generator without attributing an unmatched recording", () => {
    const html = renderToStaticMarkup(createElement(ProviderAttribution, { provenance: {
      generator: { provider: "anthropic", model: "test-model", seconds: 4 },
      reader: recordedReaderFor("INA219", tmp117Url),
    } }));

    expect(html).toContain("Driver written by: test-model on Anthropic");
    expect(html).toContain('<a href="/reader">Recorded datasheet readings</a>');
    expect(html).not.toContain("Datasheet figures read by:");
  });

  it("offers only the neutral link for legacy results with no receipts", () => {
    const html = renderToStaticMarkup(createElement(ProviderAttribution));

    expect(html).toContain('<a href="/reader">Recorded datasheet readings</a>');
    expect(html).not.toContain("Driver written by:");
    expect(html).not.toContain("Datasheet figures read by:");
  });
});
