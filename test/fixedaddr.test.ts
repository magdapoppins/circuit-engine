import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fixedAddressFromDatasheet, fixedAddressFromText, type FixedAddressResult } from "../src/lib/kit/fixedaddr";
import * as pdfReader from "../src/lib/reader/pages";

// Authored page text, not downloaded or copied from a datasheet.
function expectFound(result: FixedAddressResult, page: number, bits: 7 | 8, mentions = 1) {
  expect(result).toHaveProperty("found");
  if ("found" in result) {
    expect(result.found).toMatchObject({ address: 0x38, page, mentions });
    expect(result.found.source).toMatch(new RegExp(`\\bpage\\s+${page}\\b`, "i"));
    expect(result.found.source).toMatch(new RegExp(`\\b${bits}[\\s-]*bit\\b`, "i"));
  }
}

describe("fixedAddressFromText", () => {
  it.each([
    "The fixed I2C address is 0x38.",
    "The slave address is 0x38.",
    "Device address 38h.",
    "The I2C address of the AHT20 is 0x38.",
    "The 7-bit I2C address is 0x38.",
    "The I2C address is 0x38 (7-bit).",
  ])("finds a 7-bit address in %s", (statement) => {
    expectFound(fixedAddressFromText(["Electrical characteristics", statement]), 2, 7);
  });

  it.each([
    "The 8-bit I2C write address is 0x70.",
    "The I2C write address is 0x70 (8-bit).",
    "The 8-bit I2C read address is 0x71.",
    "The I2C read address is 0x71 (8-bit).",
    "Device address 0x70 (8-bit write byte).",
    "Device address (write, 8-bit address): 0x70.",
  ])("normalizes an explicitly 8-bit address in %s", (statement) => {
    expectFound(fixedAddressFromText([statement]), 1, 8);
  });

  it("counts matching write and read addresses and cites the first page stating the address", () => {
    const result = fixedAddressFromText([
      "Serial interface overview",
      "The 8-bit I2C write address is 0x70.",
      "The 8-bit I2C read address is 0x71.",
    ]);
    expectFound(result, 2, 8, 2);
    if ("found" in result) {
      expect(result.found.source).toContain("0x70 explicitly 8-bit write");
      expect(result.found.source).toMatch(/0x71 explicitly 8-bit read.*page 3/);
    }
  });

  it("keeps the factory default separate from general call (stored MLX90642 rev 003, pp. 10 and 17)", () => {
    const pages = Array<string>(17).fill("");
    pages[9] = "Slave address = 0x00                 Opcode = 0x06";
    pages[16] = "I2C ADDRESS - default SA = 0x66";
    expect(fixedAddressFromText(pages)).toMatchObject({
      found: { address: 0x66, page: 17, mentions: 1, source: expect.stringContaining("factory default") },
    });
  });

  it("does not shift an unqualified address just because the low bit is zero", () => {
    const result = fixedAddressFromText(["Slave address is 0x70."]);
    expect(result).toMatchObject({ found: { address: 0x70, source: expect.stringContaining("interpreted as 7-bit") } });
  });

  it.each([
    { label: "conflicting pages", pages: ["Fixed I2C address: 0x38.", "Slave address is 0x39."] },
    { label: "alternatives on one line", pages: ["I2C address is 0x38 or 0x39."] },
    { label: "register and command constants", pages: ["Status register address is 0x38. Reset command is 0x70."] },
    { label: "general call", pages: ["Fixed I2C address: 0x00."] },
    { label: "lower reserved range", pages: ["Fixed I2C address: 0x07."] },
    { label: "upper reserved range", pages: ["Fixed I2C address: 0x78."] },
    { label: "reserved after normalization", pages: ["The 8-bit I2C write address is 0xF0."] },
    { label: "odd write address", pages: ["The 8-bit I2C write address is 0x71."] },
    { label: "even read address", pages: ["The I2C read address is 0x70 (8-bit)."] },
    { label: "missing width on a direction-labelled address", pages: ["The I2C write address is 0x70."] },
    { label: "non-7/8-bit address", pages: ["10-bit I2C address is 0x38."] },
  ])("cannot judge $label", ({ pages }) => {
    const result: FixedAddressResult = fixedAddressFromText(pages);
    expect(result).not.toHaveProperty("found");
    expect(result).toHaveProperty("cannot_judge", expect.any(String));
  });
});

it("stores the same already-read pages with content hashes, even when the address is not settled", async () => {
  const outDir = mkdtempSync(join(tmpdir(), "firstack-address-"));
  const pages = ["No address stated on these pages.", "A second page."];
  const url = "https://example.test/part.pdf";
  const pdf = { url, sha256: "a".repeat(64), path: "/unused", dir: "/unused", pages: 2 };
  const download = vi.spyOn(pdfReader, "downloadPdf").mockResolvedValue(pdf);
  const read = vi.spyOn(pdfReader, "pageTexts").mockResolvedValue(pages);
  try {
    expect(await fixedAddressFromDatasheet(url, { outDir })).toHaveProperty("cannot_judge");
    const text = readFileSync(join(outDir, "page-texts.json"), "utf8");
    expect(JSON.parse(text)).toEqual(pages);
    expect(JSON.parse(readFileSync(join(outDir, "page-texts-receipt.json"), "utf8"))).toEqual({
      pdf_sha256: pdf.sha256,
      text_sha256: createHash("sha256").update(text).digest("hex"),
    });
    expect(download).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledExactlyOnceWith(pdf);
  } finally {
    download.mockRestore();
    read.mockRestore();
    rmSync(outDir, { recursive: true, force: true });
  }
});
