// pnpm order -- --netlist board.net --firmware fw/ --part U3=TMP117 [--mcu U2] [--key fak_...] [--check] [--json]
// A MOCK order (nothing is manufactured) against a running FirstAck server (PARTS_DESK_URL, PARTS_DESK_API_KEY).
// Without --key: refused. With --check: the check runs first (20 credits kept only on contact) and a pass
// places the order with the key it returns. Exit code: 0 order accepted, 1 refused, 2 usage.
import { configFromEnv } from "../src/mcp/client";
import { firstAckOrder } from "../src/lib/orderkey/client";

const argv = process.argv.slice(2).filter((a) => a !== "--");
const value = (flag: string) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
const pairs = argv.flatMap((a, i) => (a === "--part" && argv[i + 1] ? [argv[i + 1]] : [])).map((text) => { const [ref, ...mpn] = text.split("="); return [ref.trim(), mpn.join("=").trim()] as const; });
const netlistPath = value("--netlist");
const firmwareDir = value("--firmware");
if (!netlistPath || !firmwareDir || !pairs.length || pairs.some(([ref, mpn]) => !ref || !mpn)) {
  console.error("usage: pnpm order -- --netlist X.net --firmware DIR --part U3=TMP117 [--mcu U2] [--key fak_...] [--check] [--json]");
  process.exit(2);
}
try {
  const outcome = await firstAckOrder(configFromEnv(), { netlist_path: netlistPath, firmware_dir: firmwareDir, parts: Object.fromEntries(pairs), mcu_ref: value("--mcu"), key: value("--key"), run_check: argv.includes("--check") });
  console.log(argv.includes("--json") ? JSON.stringify(outcome.data ?? { text: outcome.text }, null, 1) : outcome.text);
  process.exitCode = outcome.isError ? 1 : 0;
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 2;
}
