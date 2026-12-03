// pnpm check:board -- --netlist board.net --firmware fw/ --part U3=TMP117 [--mcu U2] [--kit-root out/kit] [--no-pio] [--json]
// The customer's own KiCad netlist and own firmware, run together. Exit code: 0 contact, 1 no contact, 2 cannot judge.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exitCode, readFirmwareDir, renderText, runCheck } from "../src/lib/check/check";

const argv = process.argv.slice(2).filter((a) => a !== "--");
const value = (flag: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
const all = (flag: string) => argv.flatMap((a, i) => (a === flag && argv[i + 1] ? [argv[i + 1]] : []));
const netlistPath = value("--netlist");
const firmwareDir = value("--firmware");
const parts = all("--part").map((text) => { const [ref, ...mpn] = text.split("="); return { ref: ref.trim(), mpn: mpn.join("=").trim() }; });
if (!netlistPath || !firmwareDir || !parts.length || parts.some((p) => !p.ref || !p.mpn)) {
  console.error("usage: pnpm check:board -- --netlist X.net --firmware DIR --part U3=TMP117 [--part U4=...] [--mcu U2] [--kit-root DIR] [--no-pio] [--json]");
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), "firstack-check-"));
try {
  const result = await runCheck({ netlist: readFileSync(netlistPath, "utf8"), firmware: readFirmwareDir(firmwareDir), parts, mcu: value("--mcu"), kitRoot: value("--kit-root"), workDir: work, pio: !argv.includes("--no-pio") });
  console.log(argv.includes("--json") ? JSON.stringify(result, null, 1) : renderText(result));
  process.exitCode = exitCode(result.verdict);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
} finally {
  rmSync(work, { recursive: true, force: true });
}
