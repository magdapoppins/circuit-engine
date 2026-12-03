import { describe, expect, it } from "vitest";
import { sourceCandidate } from "../src/lib/driver/source";

// Public URL metadata from the stored AHT20 and SHT31 extraction candidates; no fetches.
const aht20 = {
  maker: "https://aosong.com/userfiles/files/media/Data%20Sheet%20AHT20.pdf",
  breakout: "https://mouser.com/datasheet/2/737/adafruit_aht20-2489423.pdf",
  guide: "https://cdn-learn.adafruit.com/downloads/pdf/adafruit-aht20.pdf",
  mirror: "https://cdn-learn.adafruit.com/assets/assets/000/123/394/original/Data_Sheet_AHT20.pdf?1691532479=",
  generic: "http://farnell.com/datasheets/4020683.pdf",
  forum: "https://forums.adafruit.com/viewtopic.php?t=178545",
};
const sht31 = {
  catalog: "https://sensirion.com/products/catalog/SHT31-DIS-B",
  breakout: "https://mouser.com/datasheet/2/737/adafruit_sht31_d_temperature_and_humidity_sensor_b-1915282.pdf",
  generic: "http://farnell.com/datasheets/4376681.pdf",
  code: "https://github.com/adafruit/Adafruit_SHT31/blob/master/Adafruit_SHT31.cpp",
};

describe("datasheet candidate ranking", () => {
  it("puts the Aosong PDF ahead of mirrors and breakout guides without penalizing the CDN itself", () => {
    const maker = sourceCandidate("AHT20", { url: aht20.maker });
    const mirror = sourceCandidate("AHT20", { url: aht20.mirror });
    const generic = sourceCandidate("AHT20", { url: aht20.generic });
    const breakout = sourceCandidate("AHT20", { url: aht20.breakout });
    expect([maker.kind, mirror.kind, generic.kind, breakout.kind]).toEqual([
      "maker-pdf", "named-mirror", "generic-pdf", "guide",
    ]);
    expect(maker.score).toBeGreaterThan(mirror.score);
    expect(mirror.score).toBeGreaterThan(generic.score);
    expect(generic.score).toBeGreaterThan(breakout.score);
    expect(sourceCandidate("AHT20", { url: aht20.guide }).kind).toBe("guide");
  });

  it("tries an opaque SHT31 PDF before catalog HTML and breakout docs, without vouching for it", () => {
    const generic = sourceCandidate("SHT31", { url: sht31.generic });
    const catalog = sourceCandidate("SHT31", { url: sht31.catalog });
    const breakout = sourceCandidate("SHT31", { url: sht31.breakout });
    const html = sourceCandidate("SHT31", { url: "https://example.test/parts/sht31" });
    expect([generic.kind, html.kind, catalog.kind, breakout.kind]).toEqual(["generic-pdf", "possible-html", "catalog", "guide"]);
    expect(generic.reason).toMatch(/do not establish/);
    expect(generic.score).toBeGreaterThan(html.score);
    expect(html.score).toBeGreaterThan(catalog.score);
    expect(catalog.score).toBeGreaterThan(breakout.score);
  });

  it("recognizes an explicitly named Sensirion family PDF without matching other families", () => {
    const url = "https://sensirion.com/media/documents/example/Sensirion_Datasheet_SHT3x-DIS.pdf";
    const family = sourceCandidate("SHT31-DIS-B", { url });
    expect(family.kind).toBe("maker-pdf");
    expect(family.reason).toMatch(/family.*not verified/);
    expect(sourceCandidate("SHT40", { url }).kind).toBe("generic-pdf");
  });

  it.each([
    "https://aosong.com/Datasheet_AHT200.pdf",
    "https://aosong.com/Datasheet_AHT2.pdf",
    "https://aosong.com/Datasheet_AHT20XL.pdf",
  ])("does not give a different part a named match: %s", (url) => {
    expect(sourceCandidate("AHT20", { url }).kind).toBe("generic-pdf");
  });

  it("accepts real manufacturer subdomains, not spoofed domain suffixes", () => {
    const path = "/Datasheet_AHT20.pdf";
    expect(sourceCandidate("AHT20", { url: `https://docs.aosong.com${path}` }).kind).toBe("maker-pdf");
    for (const host of ["fakeaosong.com", "aosong.com.example.test"]) {
      expect(sourceCandidate("AHT20", { url: `https://${host}${path}` }).kind).toBe("named-mirror");
    }
  });

  it.each(["ds", "gpn"])("treats a TI /lit/%s route as PDF-shaped only on TI hosts", (route) => {
    const path = `/lit/${route}/tmp1075`;
    expect(sourceCandidate("TMP1075", { url: `https://www.ti.com${path}` }).kind).toBe("maker-pdf");
    expect(sourceCandidate("TMP1075", { url: `https://ti.com.example.test${path}` }).kind).toBe("possible-html");
  });

  it("recognizes an encoded PDF extension and uses a title as a naming hint", () => {
    const assessment = sourceCandidate("AHT20", { url: "https://example.test/123%2EPDF", title: "AHT20 Data Sheet" });
    expect(assessment.kind).toBe("named-mirror");
    expect(assessment.reason).toMatch(/not verified/);
  });

  it("ignores .pdf in the query and uses a breakout title to demote an opaque PDF", () => {
    expect(sourceCandidate("AHT20", { url: "https://example.test/view?file=aht20.pdf" }).kind).toBe("possible-html");
    expect(sourceCandidate("AHT20", { url: aht20.generic, title: "AHT20 Breakout Board" }).kind).toBe("guide");
  });

  it.each([
    aht20.forum,
    sht31.code,
    "https://e2e.ti.com/support/sensor-forum/TMP1075",
    "ftp://example.test/SHT31.pdf",
    "not a URL",
    "https:example.test/SHT31.pdf",
    "https://example.test/bad%zz.pdf",
  ])("rejects non-document candidates: %s", (url) => {
    const assessment = sourceCandidate("SHT31", { url });
    expect(assessment.kind).toBe("rejected");
    expect(assessment.score).toBeLessThan(0);
  });
});
