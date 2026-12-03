// This fixture uses the saved FirstAck TMP1075 reading and driver. Only the prior-run receipt is stubbed.
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readStoredKit } from "@/lib/kit/kit";

export const TMP1075_ROOT = join(__dirname, "fixtures/orderkey/kit");
export const TMP1075_ATO = readStoredKit("TMP1075", TMP1075_ROOT)!.ato!;

export function seedReviewedKit(root: string) {
  const kitRoot = join(root, "kit");
  const mpn = "TMP1075";
  const dir = join(kitRoot, mpn);
  cpSync(join(TMP1075_ROOT, mpn), dir, { recursive: true });
  const circuit = readStoredKit(mpn, kitRoot)!.circuit!;
  mkdirSync(join(dir, "run"));
  writeFileSync(join(dir, "run/circuit.json"), JSON.stringify(circuit));
  writeFileSync(join(dir, "run/evidence.json"), JSON.stringify({ mpn, proven: true, mutate: null, datasheet_url: circuit.source_url }));
}
