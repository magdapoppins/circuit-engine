import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { POST as check } from "@/app/api/v1/check/route";
import { POST as demoItem } from "@/app/api/v1/demo/item/route";
import { POST as driver } from "@/app/api/v1/driver/route";
import { POST as order } from "@/app/api/v1/order/route";
import { POST as orderKey } from "@/app/api/v1/orderkey/route";
import { POST as review } from "@/app/api/v1/review/route";
import { readFirmwareDir } from "@/lib/check/check";
import { getDb } from "@/lib/db";
import * as ledger from "@/lib/ledger";
import { BASE, fakeCreem } from "./fake-creem";
import { seedReviewedKit, TMP1075_ATO } from "./review-fixture";

it("every v1 payment refusal sends a retryable checkout without booking a debit", async () => {
  const globals = globalThis as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
  const fixture = join(__dirname, "fixtures", "check");
  const { paths, components } = JSON.parse(readFileSync(new URL("../public/openapi.json", import.meta.url), "utf8"));
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  const temp = mkdtempSync(join(tmpdir(), "payment-contract-"));
  vi.stubEnv("KIT_OUT_ROOT", temp);
  try {
    cpSync(join(fixture, "kit"), join(temp, "kit"), { recursive: true });
    seedReviewedKit(temp);
    // Import after configuring the database: the kit route sweeps stale jobs on load.
    const { POST: kit } = await import("@/app/api/v1/kit/route");
    const customer = await ledger.ensureCustomer("payment@example.com");
    const design = {
      netlist: readFileSync(join(fixture, "board", "tmpnode.net"), "utf8"),
      firmware_files: readFirmwareDir(join(fixture, "fw", "tmpnode")),
      parts: { U3: "TMP117" },
    };
    const cases = [
      ["demo/item", demoItem, { prove: true }, 1],
      ["check", check, design, 20],
      ["driver", driver, { mpn: "TMP117" }, 20],
      ["kit", kit, { mpn: "ACM1234" }, 100],
      ["order", order, design, 20],
      ["orderkey", orderKey, design, 20],
      ["review", review, { mpn: "TMP1075", ato: TMP1075_ATO }, 20],
    ] as const;
    const documented402s = Object.entries(paths).flatMap(([path, item]) =>
      Object.entries(item as Record<string, { responses?: Record<string, unknown> }>).flatMap(([method, operation]) =>
        operation.responses?.["402"] ? [`${method} ${path}`] : []));
    expect(documented402s.sort()).toEqual(cases.map(([path]) => `post /api/v1/${path}`).sort());
    for (const [path, post, body, credits] of cases) {
      expect(paths[`/api/v1/${path}`].post.responses["402"].$ref).toBe("#/components/responses/PaymentRequired");
      const response = await post(new Request(`http://localhost/api/v1/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": customer.api_key },
        body: JSON.stringify(body),
      }));
      expect(response.status, path).toBe(402);
      const payload = await response.json();
      expect(Object.keys(payload), path).toEqual(expect.arrayContaining(components.schemas.PaymentRequired.required));
      expect(payload, path).toMatchObject({
        error: "payment_required",
        credits_needed: credits,
        balance: 0,
        checkout_url: expect.stringMatching(/^https:\/\/creem\.io\/test\/checkout\//),
        retry_after_payment: true,
      });
    }
    expect(await ledger.balance(customer.id)).toBe(0);
    expect(ledger.entries(customer.id)).toEqual([]);
    expect(getDb().prepare("SELECT id FROM items WHERE customer_id = ?").all(customer.id)).toEqual([]);
  } finally {
    globals.partsDeskDb?.close();
    delete globals.partsDeskDb;
    delete globals.partsDeskPacks;
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    rmSync(temp, { recursive: true, force: true });
  }
});
