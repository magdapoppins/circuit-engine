// Register our webhook in CREEM and keep its secret in .env.local (never printed).
// Run: pnpm creem:webhook https://public-host   (the path /api/creem/webhook is added when missing)
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { registerWebhook } from "../src/lib/creem";
import { SUBSCRIPTION_EVENTS } from "../src/lib/creem-subscriptions";

const PATH = "/api/creem/webhook";
// credits.granted is only logged: CREEM itself grants the credits for one-time packs.
const EVENTS = ["checkout.completed", "credits.granted", ...SUBSCRIPTION_EVENTS];

async function main() {
  const arg = process.argv[2];
  if (!arg || !/^https:\/\//.test(arg)) throw new Error("usage: pnpm creem:webhook https://public-host");
  const url = new URL(arg);
  if (url.pathname === "/" || url.pathname === "") url.pathname = PATH;

  const webhook = await registerWebhook({ url: url.toString(), name: "parts-desk", events: EVENTS });
  if (!webhook.secret) throw new Error(`CREEM created ${webhook.id} without returning a secret`);

  const file = resolve(process.cwd(), ".env.local");
  const line = `CREEM_WEBHOOK_SECRET=${webhook.secret}`;
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : [];
  const at = lines.findIndex((existing) => existing.startsWith("CREEM_WEBHOOK_SECRET="));
  if (at >= 0) lines[at] = line;
  else lines.push(line);
  writeFileSync(file, `${lines.join("\n").replace(/\n+$/, "")}\n`, { mode: 0o600 });

  console.log(`registered ${webhook.id} -> ${webhook.url} (${webhook.events.join(", ")}), status ${webhook.status}`);
  console.log("CREEM_WEBHOOK_SECRET written to .env.local; restart the server so it reads it.");
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
