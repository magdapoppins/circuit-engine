// Provision a demo customer and print its hosted CREEM test checkout. Never grant credits.
// Run: pnpm demo:customer [--email kit-demo@example.com] [--pack 600]
// Writes the app key to this worktree's .env.local as KIT_DEMO_API_KEY (never printed).
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { balance, ensureCustomer, isPack, topupCheckout } from "../src/lib/ledger";

async function main() {
  const args = process.argv.slice(2);
  const flag = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
  const email = flag("--email") ?? "kit-demo@example.com";
  if (args.includes("--credits") || args.includes("--ref")) throw new Error("Free demo grants were removed. Choose --pack 200 or --pack 600.");
  const pack = flag("--pack") ?? "600";
  if (!isPack(pack)) throw new Error("Choose --pack 200 or --pack 600.");
  const customer = await ensureCustomer(email);
  const { checkout_url } = await topupCheckout(customer.id, pack);
  const path = ".env.local";
  const lines = (existsSync(path) ? readFileSync(path, "utf8").split("\n") : []).filter((line) => line && !line.startsWith("KIT_DEMO_API_KEY="));
  writeFileSync(path, [...lines, `KIT_DEMO_API_KEY=${customer.api_key}`, ""].join("\n"), { mode: 0o600 });
  console.log(`Balance: ${await balance(customer.id)} credits. App key written to ${path} (KIT_DEMO_API_KEY).`);
  console.log(`Human funding: ${checkout_url} (CREEM test mode)`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
