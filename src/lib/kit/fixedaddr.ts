// A part with one fixed (or factory-default) address often has no address table: the address is only stated in a
// sentence or a frame drawing ("fixed I2C address 0x44", "Slave address = 0x66"). This reads the datasheet's own
// text layer for such statements. It answers only when the text states exactly one bus address; anything else is
// "cannot judge", with the reason. Nothing is guessed and no model is asked.
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { downloadPdf, pageTexts, readerRoot } from "../reader/pages";

export interface FixedAddress {
  address: number;
  page: number;
  /** How many times the text states it. */
  mentions: number;
  /** "datasheet text, page N (stated address, no address table)". */
  source: string;
}

export type FixedAddressResult = { found: FixedAddress } | { cannot_judge: string };

const WIDTH = String.raw`[78][ -]?bit`;
const DIRECTION = String.raw`read|write`;
const QUALIFIER = String.raw`(?:${WIDTH}|${DIRECTION})`;
const PARENS = String.raw`\(\s*${QUALIFIER}(?:[\s,]+${QUALIFIER})?(?:\s+(?:address|byte))?\s*\)`;
const BUS = String.raw`i2c|i²c|iic|smbus`;
const HEX = String.raw`(?:0x[0-9a-f]{1,2}|[0-9a-f]{1,2}h)\b`;
// Only look at a labelled address, not every number in the communication section. A bare read/write
// address needs a width or bus/device label; memory and register descriptions have those words too.
const STATEMENT = new RegExp([
  String.raw`\b(?<prefix>(?:(?:fixed|(?:factory[ -])?default|${QUALIFIER})\s+){0,3})`,
  String.raw`(?<label>(?:(?:${BUS})\s+)?(?:(?:slave|device|target|sensor|bus)\s+)?)`,
  String.raw`(?<beforeLabel>(?:${QUALIFIER}\s+){0,2})address\b`,
  String.raw`(?:\s+of\s+(?:the\s+)?[\w-]+(?=\s+is\b))?\s*`,
  String.raw`(?<afterLabel>${PARENS})?\s*`,
  String.raw`(?:(?:is\b|of\b|[=:-])\s*)?(?:(?:fixed\s+(?:at|to)|set\s+to)\s+)?`,
  String.raw`(?<defaultLabel>(?:factory[ -])?default\s+(?:sa\s*)?(?:is\b|=|:)?\s*)?`,
  String.raw`(?<beforeValue>(?:${QUALIFIER}\s+){0,2})\(?(?<token>${HEX})`,
].join(""), "gi");
const SUFFIX = new RegExp(String.raw`^\s*(?:${PARENS}|${WIDTH}\b(?:\s+(?:${DIRECTION})\b)?)`, "i");
const ADDITIONAL_VALUE = new RegExp(String.raw`^\s*\)?\s*(?:,\s*(?:(?:or|and)\s+)?|\bor\s+|\band\s+|/\s*|[–-]\s*|\bto\s+)\(?${HEX}`, "i");
const hexOf = (n: number) => `0x${n.toString(16).toUpperCase().padStart(2, "0")}`;

/** Pure: per-page text -> the single address the text states, or why none can be taken. */
export function fixedAddressFromText(texts: string[]): FixedAddressResult {
  const seen = new Map<number, { page: number; mentions: number; encodings: Map<string, number> }>();
  let ambiguity: string | null = null;
  texts.forEach((original, index) => {
    const text = original.replace(/[‐-―−]/g, "-").replace(/\s+/g, " ");
    for (const match of text.matchAll(STATEMENT)) {
      const { prefix, label, beforeLabel, afterLabel, beforeValue, defaultLabel, token } = match.groups!;
      const tail = text.slice(match.index + match[0].length);
      const suffix = SUFFIX.exec(tail);
      const qualifiers = [prefix, beforeLabel, afterLabel, beforeValue, suffix?.[0]].join(" ").toLowerCase();
      const seven = /\b7[ -]?bit\b/.test(qualifiers);
      const eight = /\b8[ -]?bit\b/.test(qualifiers);
      const read = /\bread\b/.test(qualifiers);
      const write = /\bwrite\b/.test(qualifiers);
      // A width alone is insufficient on a bare "address" (e.g. a register map's 8-bit address).
      if (!label.trim() && !(eight && (read || write))) continue;
      const leading = text.slice(0, match.index);
      if (/\b(?:register|memory|command)\s*$/i.test(leading)) continue;
      if (/\b(?:\d{2,}|[0-69])[ -]?bit\s+$/i.test(leading)) {
        ambiguity ??= `a non-7/8-bit address is stated on page ${index + 1}`;
        continue;
      }
      if (ADDITIONAL_VALUE.test(tail.slice(suffix?.[0].length ?? 0))) {
        ambiguity ??= `multiple values are listed for the address on page ${index + 1}`;
        continue;
      }
      const value = parseInt(token.replace(/h$/i, ""), 16);
      if ((seven && eight) || (read && write) || (eight && ((write && value % 2 !== 0) || (read && value % 2 !== 1)))) {
        ambiguity ??= `the address encoding for ${hexOf(value)} on page ${index + 1} is inconsistent`;
        continue;
      }
      // A direction label without a width does not tell us whether the number includes the R/W bit.
      if (!seven && !eight && (read || write)) {
        ambiguity ??= `the ${read ? "read" : "write"} address ${hexOf(value)} on page ${index + 1} does not state its bit width`;
        continue;
      }
      const address = eight ? value >> 1 : value;
      // A general-call frame (e.g. "Slave address = 0x00") is not a second part address.
      if (address === 0) continue;
      if (address < 0x08 || address > 0x77) {
        ambiguity ??= `${hexOf(value)} on page ${index + 1} does not encode a usable 7-bit device address`;
        continue;
      }
      const width = eight
        ? `${hexOf(value)} explicitly 8-bit${read ? " read" : write ? " write" : ""}, shifted to 7-bit`
        : seven ? "explicitly 7-bit" : "unqualified, interpreted as 7-bit";
      const encoding = defaultLabel || /\bdefault\b/i.test(prefix) ? `factory default, ${width}` : width;
      const entry = seen.get(address);
      if (entry) {
        entry.mentions++;
        if (!entry.encodings.has(encoding)) entry.encodings.set(encoding, index + 1);
      } else seen.set(address, { page: index + 1, mentions: 1, encodings: new Map([[encoding, index + 1]]) });
    }
  });
  if (ambiguity) return { cannot_judge: `the datasheet has no address table; ${ambiguity}; none chosen` };
  if (!seen.size) return { cannot_judge: "the datasheet has no address table and its text states no single bus address; not guessed" };
  if (seen.size > 1) return { cannot_judge: `the datasheet has no address table and its text states ${seen.size} different addresses (${[...seen.keys()].sort((a, b) => a - b).map(hexOf).join(", ")}); none chosen` };
  const [[address, at]] = [...seen];
  const encodings = [...at.encodings].map(([encoding, page]) => page === at.page ? encoding : `${encoding} (page ${page})`);
  return { found: { address, page: at.page, mentions: at.mentions, source: `datasheet text, page ${at.page} (stated address ${hexOf(address)}; ${encodings.join("; ")}; no address table)` } };
}

interface FixedAddressOptions {
  /** Optional, private staged kit directory. Replay consumes this file; no API serves it. */
  outDir?: string;
  log?: (line: string) => void;
}

export async function fixedAddressFromDatasheet(url: string, options: FixedAddressOptions = {}): Promise<FixedAddressResult> {
  try {
    const pdf = await downloadPdf(url, readerRoot());
    const pages = await pageTexts(pdf);
    if (options.outDir) {
      try {
        const text = JSON.stringify(pages);
        // Match the offline replay reader's maximum JSON artifact size. Never truncate positive/negative evidence.
        if (Buffer.byteLength(text) <= 4 * 1024 * 1024) {
          mkdirSync(options.outDir, { recursive: true, mode: 0o700 });
          const receipt = { pdf_sha256: pdf.sha256, text_sha256: createHash("sha256").update(text).digest("hex") };
          writeFileSync(join(options.outDir, "page-texts-receipt.json"), JSON.stringify(receipt), { mode: 0o600 });
          writeFileSync(join(options.outDir, "page-texts.json"), text, { mode: 0o600 });
        } else options.log?.("fixed address: page text exceeds the offline replay size limit; not stored");
      } catch {
        options.log?.("fixed address: could not store page text for offline replay");
      }
    }
    return fixedAddressFromText(pages);
  } catch (error) {
    return { cannot_judge: `the datasheet has no address table and its text could not be read for a stated address (${String(error instanceof Error ? error.message : error).slice(0, 100)}); not guessed` };
  }
}
