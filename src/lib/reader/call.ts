// The one entry the text pipeline calls (src/lib/driver/extract.ts), only when READER is vision or both.
// A wall that cannot run (no PDF behind the URL, endpoint down) returns null and the text result stands.
import { readFileSync } from "node:fs";
import type { Agreement, Facts } from "../driver/spec";
import { readerMode, readingWall, storedReadingPath } from "./index";
import type { ReadingBlock } from "./types";

export async function wallAgreement(mpn: string, url: string, passNames: string[], textRuns: Facts[][], log: (line: string) => void = () => {}): Promise<Agreement | null> {
  const mode = readerMode();
  if (mode === "text") return null;
  try {
    const wall = await readingWall({ mpn, url, mode, textRuns: Object.fromEntries(passNames.map((name, index) => [name, textRuns[index] ?? []])), log });
    // No vision reading came back at all: nothing to vote with.
    if (wall.block.stats.failed_requests === wall.block.stats.requests) {
      log("reading wall: every vision request failed; the text readings stand");
      return null;
    }
    return wall.agreement;
  } catch (error) {
    log(`reading wall did not run (${String(error instanceof Error ? error.message : error).slice(0, 160)}); the text readings stand`);
    return null;
  }
}

/**
 * The reading block for a kit result: the wall's last run for this part, when the wall is switched on and it read
 * the same document the kit was built from. Facts with page numbers and the source link; no page text, no images.
 */
export function readingFor(mpn: string, datasheetUrl: string | null | undefined): ReadingBlock | undefined {
  if (readerMode() === "text" || !datasheetUrl) return undefined;
  try {
    const { block } = JSON.parse(readFileSync(storedReadingPath(mpn), "utf8")) as { block: ReadingBlock };
    return block.source_url === datasheetUrl ? block : undefined;
  } catch {
    return undefined;
  }
}
