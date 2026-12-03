import { publicToolStatus } from "../../../../scripts/doctor";
import { searchProducts } from "@/lib/creem";
import { search } from "@/lib/keenable";

export const dynamic = "force-dynamic";

const QUICK = { retries: 0, timeoutMs: 8_000 };

const alive = (check: () => Promise<unknown>) =>
  Promise.resolve()
    .then(check)
    .then(
      () => true,
      (error: unknown) => {
        console.error("health check failed:", error instanceof Error ? error.message : error);
        return false;
      },
    );

export async function GET() {
  const [keenable, creem, tools] = await Promise.all([
    alive(() => search("ESP32 datasheet", { maxResults: 1, ...QUICK })),
    alive(() => searchProducts({ page_size: 1 }, QUICK)),
    publicToolStatus(),
  ]);
  return Response.json({ ok: true, keenable, creem, tools });
}
