// Local demo state for the library pages and their screenshots (never run by the test suite or the app):
//   KIT_OUT_ROOT=/tmp/x DATABASE_PATH=/tmp/x/app.db LIBRARY_SEED_API_KEY=<local-only key> pnpm exec tsx test/library-seed.ts
// 1. Puts the repo's stored TMP1075 kit into the kit store and runs the real gate on it (g++ only), once unbroken
//    and once with the address strap flipped, so the store holds a real run with its bus trace.
// 2. Writes a demo customer with one kept debit and one reversed debit for those two runs straight into the local
//    SQLite ledger. These rows are SEEDED: no CREEM call is made, their transaction ids say "seed".
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDb } from "../src/lib/db";
import { failureCause } from "../src/lib/kit/billing";
import type { KitJob } from "../src/lib/kit/job";
import { runKit } from "../src/lib/kit/kit";
import { entries } from "../src/lib/ledger";

const root = process.env.KIT_OUT_ROOT;
const key = process.env.LIBRARY_SEED_API_KEY;
if (!root || !key || !process.env.DATABASE_PATH) throw new Error("set KIT_OUT_ROOT, DATABASE_PATH and LIBRARY_SEED_API_KEY");
const outRoot = join(root, "kit");
if (existsSync(outRoot) || existsSync(process.env.DATABASE_PATH)) throw new Error("Use an empty temporary kit root and a new database for this fixture.");
mkdirSync(join(outRoot, "TMP1075"), { recursive: true });
cpSync("test/fixtures/orderkey/kit/TMP1075/base.json", join(outRoot, "TMP1075", "base.json"));

const pass = await runKit("TMP1075", { outRoot, strength: false });
const flipped = await runKit("TMP1075", { outRoot, strength: false, mutate: "flip-strap" });
if (!pass.proven || flipped.proven) throw new Error("Expected the fixture kit to pass and the flipped strap to fail.");
console.log(pass.evidence.verdict, "\n", flipped.evidence.verdict);

const db = getDb();
entries("none"); // creates the ledger's metadata table
db.prepare("INSERT OR IGNORE INTO customers (id, api_key, email, creem_customer_id, creem_account_id) VALUES ('cus_seed', ?, 'seed@example.invalid', 'seed', 'seed')").run(key);
const runs: [string, typeof pass, string | null, string][] = [["kit_5eed000000000001", pass, null, "2026-12-03T11:02:10.000Z"], ["kit_5eed000000000002", flipped, "flip-strap", "2026-12-03T11:04:40.000Z"]];
for (const [id, run, mutate, at] of runs) {
  const job = { id, status: "done", mpn: "TMP1075", mutate, created_at: at, finished_at: at, progress: [], proven: run.proven, verdict: run.evidence.verdict, error: null, result: run, gate: {}, svg: null, mutation_applied: run.evidence.mutation_applied, cached: true, generated_at: null, delivered_at: at } as unknown as KitJob;
  mkdirSync(join(root, "kit-jobs"), { recursive: true });
  writeFileSync(join(root, "kit-jobs", `${id}.json`), JSON.stringify({ ...job, result: null }));
  db.prepare("INSERT OR REPLACE INTO items (id, customer_id, kind, input_json, status, charged, created_at) VALUES (?, 'cus_seed', 'kit', ?, ?, 1, ?)").run(id, JSON.stringify({ mpn: "TMP1075", ...(mutate ? { mutate } : {}) }), run.proven ? "done" : "failed", at);
  db.prepare("INSERT OR REPLACE INTO ledger (id, customer_id, item_id, kind, amount, creem_tx_id, created_at) VALUES (?, 'cus_seed', ?, 'debit', 100, ?, ?)").run(`led_d_${id}`, id, `seed_debit_${id.slice(-4)}`, at);
  if (!run.proven) {
    const later = at.replace(".000Z", ".900Z");
    db.prepare("INSERT OR REPLACE INTO ledger (id, customer_id, item_id, kind, amount, creem_tx_id, created_at) VALUES (?, 'cus_seed', ?, 'reverse', 100, ?, ?)").run(`led_r_${id}`, id, `seed_reverse_${id.slice(-4)}`, later);
    db.prepare("INSERT OR REPLACE INTO ledger_metadata (ledger_id, pack, amount_eur, cause) VALUES (?, '200', 9.5, ?)").run(`led_r_${id}`, failureCause(job));
  }
}
console.log("seeded", root);
