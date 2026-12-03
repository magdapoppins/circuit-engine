// Upsert test-mode pack and monthly products by external_id. Safe to re-run: pnpm creem:setup
import { PLANS, type Plan } from "../src/lib/creem-plans";
import { planProductId } from "../src/lib/creem-subscriptions";
import { PACKS, packProductId, type Pack } from "../src/lib/ledger";

async function main() {
  console.log("CREEM test mode");
  for (const plan of Object.keys(PLANS) as Plan[]) {
    const { name, price_cents, checks, kits } = PLANS[plan];
    console.log(`${name} (planned): ${await planProductId(plan)} (EUR ${price_cents / 100}/month; ${checks} checks + ${kits} kits)`);
  }
  for (const pack of Object.keys(PACKS) as Pack[]) {
    const { credits, price_cents, external_id } = PACKS[pack];
    console.log(`${external_id}: ${await packProductId(pack)} (EUR ${price_cents / 100} = ${credits} credits)`);
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
