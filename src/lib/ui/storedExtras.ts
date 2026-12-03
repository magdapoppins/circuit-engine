// Server only: read-only extras of a stored kit for GET /api/v1/kit, taken from the kit's own base.json and
// the monitor table. The screen shows them as they are; a field that is not there is left out.
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { safeName } from "../driver/run";
import { listWatches } from "../history";

export interface StoredExtras {
  /** When the stored driver's PlatformIO build and example run finished. */
  built_at: string | null;
  examples: { passed: number; total: number } | null;
  /** A Keenable monitor is registered for this part or its datasheet. */
  watched: boolean;
}

export function storedExtras(mpn: string, outRoot?: string): StoredExtras {
  const out: StoredExtras = { built_at: null, examples: null, watched: false };
  try {
    const path = join(resolve(outRoot ?? join(process.cwd(), "out", "kit"), safeName(mpn)), "base.json");
    if (!existsSync(path)) return out;
    const base = JSON.parse(readFileSync(path, "utf8")) as { mpn?: string; spec?: { datasheet_url?: string }; driver_evidence?: { compiled?: boolean; finished_at?: string; worked_examples?: number; examples_passed?: number } };
    const evidence = base.driver_evidence;
    if (evidence?.compiled === true && typeof evidence.finished_at === "string") out.built_at = evidence.finished_at;
    if (typeof evidence?.examples_passed === "number" && typeof evidence.worked_examples === "number") out.examples = { passed: evidence.examples_passed, total: evidence.worked_examples };
    const url = base.spec?.datasheet_url;
    out.watched = listWatches().some((watch) => watch.kitId.toUpperCase() === (base.mpn ?? mpn).toUpperCase() || (!!url && watch.url === url));
  } catch {
    // extras only: the kit itself is still served
  }
  return out;
}
