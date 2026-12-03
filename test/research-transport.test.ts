import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getPackage } from "@/app/api/v1/parts/[mpn]/atopile-package/route";
import { GET as getPrompt } from "@/app/api/v1/parts/[mpn]/prompt/route";
import { GET as getResearchRoute } from "@/app/api/v1/parts/[mpn]/research/route";
import { firstAckAtopilePackage, firstAckResearch } from "@/mcp/research-tool";

const mocks = vi.hoisted(() => ({
  getResearch: vi.fn(), renderPrompt: vi.fn(), getAtopilePackage: vi.fn(),
  loadPart: vi.fn(), hasKeptDebit: vi.fn(), findCustomerByApiKey: vi.fn(),
}));
vi.mock("@/lib/library/research", () => ({ getResearch: mocks.getResearch, renderPrompt: mocks.renderPrompt }));
vi.mock("@/lib/library/atopile-package", () => ({ getAtopilePackage: mocks.getAtopilePackage }));
vi.mock("@/lib/library/read", () => ({ loadPart: mocks.loadPart }));
vi.mock("@/lib/kit/billing", () => ({ hasKeptDebit: mocks.hasKeptDebit, RELEASE_NOTE: "Existing release note" }));
vi.mock("@/lib/ledger", () => ({ findCustomerByApiKey: mocks.findCustomerByApiKey }));

const baseUrl = "http://firstack.test";
const apiKey = "test-key";
const part = "TMP117";
const research = {
  mpn: part, mcu: "esp32", verdict: "proven", summary: "Passed the simulation gate.",
  next_prompt: "Review the evidence first.", evidence: { simulation: true },
};
const files = { "sensor.ato": "module Sensor: pass" };
const request = (route: string, key?: string) => new Request(`${baseUrl}/api/v1/parts/tmp117/${route}`, {
  headers: key === undefined ? {} : { "x-api-key": key },
});
const at = (mpn = "tmp117") => ({ params: Promise.resolve({ mpn }) });

beforeEach(() => {
  vi.resetAllMocks();
  mocks.findCustomerByApiKey.mockImplementation((key) => key === apiKey ? { id: "customer_1" } : null);
  mocks.getResearch.mockReturnValue(research);
  mocks.renderPrompt.mockReturnValue("Rendered prompt");
  mocks.loadPart.mockReturnValue({ mpn: part });
  mocks.getAtopilePackage.mockResolvedValue({ files });
});

describe("stored research GET routes", () => {
  it("returns the full public projection without a key and forwards a validated viewer when supplied", async () => {
    for (const [key, viewer] of [[undefined, undefined], [apiKey, "customer_1"]]) {
      const response = await getResearchRoute(request("research", key), at());
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual(research);
      expect(mocks.getResearch).toHaveBeenLastCalledWith("tmp117", viewer);
    }
  });

  it.each([["", "claude-code", undefined], ["?target=atopile", "atopile", apiKey]])(
    "returns exactly the prompt envelope for target query %j", async (query, target, key) => {
      const response = await getPrompt(request(`prompt${query}`, key), at());
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ mpn: part, mcu: "esp32", target, verdict: "proven", prompt: "Rendered prompt" });
      expect(mocks.getResearch).toHaveBeenCalledWith("tmp117", key ? "customer_1" : undefined);
      expect(mocks.renderPrompt).toHaveBeenCalledWith(research, target);
    },
  );

  it.each(["?target=", "?target=other"])("rejects bad prompt target %j before projection", async (query) => {
    expect((await getPrompt(request(`prompt${query}`), at())).status).toBe(400);
    expect(mocks.getResearch).not.toHaveBeenCalled();
    expect(mocks.renderPrompt).not.toHaveBeenCalled();
  });

  it.each(["wrong", ""])("rejects a supplied invalid key %j on both public reads", async (key) => {
    expect((await getResearchRoute(request("research", key), at())).status).toBe(401);
    expect((await getPrompt(request("prompt", key), at())).status).toBe(401);
    expect(mocks.getResearch).not.toHaveBeenCalled();
  });

  it("reports missing research on both public reads", async () => {
    mocks.getResearch.mockReturnValue(null);
    for (const [route, handler] of [["research", getResearchRoute], ["prompt", getPrompt]] as const) {
      const response = await handler(request(route), at("unknown"));
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
    }
    expect(mocks.renderPrompt).not.toHaveBeenCalled();
  });
});

describe("stored atopile package GET route", () => {
  it.each([undefined, "wrong"])("requires a valid key (got %j) before any library access", async (key) => {
    expect((await getPackage(request("atopile-package", key), at())).status).toBe(401);
    expect(mocks.loadPart).not.toHaveBeenCalled();
    expect(mocks.getAtopilePackage).not.toHaveBeenCalled();
  });

  it("reports an unknown part before checking entitlement or retrieving files", async () => {
    mocks.loadPart.mockReturnValue(null);
    const response = await getPackage(request("atopile-package", apiKey), at("unknown"));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
    expect(mocks.hasKeptDebit).not.toHaveBeenCalled();
    expect(mocks.getAtopilePackage).not.toHaveBeenCalled();
  });

  it("checks entitlement on the canonical part before retrieving files", async () => {
    mocks.hasKeptDebit.mockReturnValue(false);
    const response = await getPackage(request("atopile-package", apiKey), at());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: { code: "files_not_released", message: "Existing release note" } });
    expect(mocks.hasKeptDebit).toHaveBeenCalledWith("customer_1", part);
    expect(mocks.getAtopilePackage).not.toHaveBeenCalled();
  });

  it("returns files only to an entitled viewer, or no_files if unavailable", async () => {
    mocks.hasKeptDebit.mockReturnValue(true);
    const response = await getPackage(request("atopile-package", apiKey), at());
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ files });
    expect(mocks.getAtopilePackage).toHaveBeenCalledWith("tmp117");
    mocks.getAtopilePackage.mockResolvedValue(null);
    const missing = await getPackage(request("atopile-package", apiKey), at());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toMatchObject({ error: { code: "no_files" } });
  });
});

describe("stored research MCP clients", () => {
  const fetcher = vi.fn<typeof fetch>();
  const cfg = { baseUrl, apiKey, fetch: fetcher };

  it("uses only GET research, passes the stored response through, and uses short text", async () => {
    fetcher.mockResolvedValue(Response.json(research));
    expect(await firstAckResearch(cfg, { mpn: " A/B ", mcu: "esp32" })).toEqual({
      text: `${part} (proven): ${research.summary}`, isError: false, data: research,
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`${baseUrl}/api/v1/parts/A%2FB/research`, {
      method: "GET", redirect: "error", headers: { "x-api-key": apiKey }, signal: expect.any(AbortSignal),
    });
  });

  it("returns an unknown MPN as a non-error with a kit suggestion but submits nothing", async () => {
    fetcher.mockResolvedValue(Response.json({ error: { code: "not_found" } }, { status: 404 }));
    const result = await firstAckResearch(cfg, { mpn: "unknown" });
    expect(result.isError).toBe(false);
    expect(result.data).toMatchObject({ mpn: "unknown", mcu: "esp32", verdict: "not_proven", next_prompt: expect.stringContaining("100 credits, kept only on a pass") });
    expect(result.data).not.toHaveProperty("files");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("reads the package with GET and preserves denial and next action", async () => {
    const error = { code: "files_not_released", message: "Existing release note" };
    fetcher.mockResolvedValueOnce(Response.json({ error }, { status: 403 })).mockResolvedValueOnce(Response.json({ files }));
    const denied = await firstAckAtopilePackage(cfg, { mpn: part });
    expect(denied).toMatchObject({ isError: true, data: { http_status: 403, error, next_action: expect.stringContaining("firstack_kit") } });
    expect(denied.text).toContain(error.message);
    expect(await firstAckAtopilePackage(cfg, { mpn: part })).toMatchObject({ isError: false, data: { files } });
    expect(fetcher.mock.calls).toEqual(Array.from({ length: 2 }, () => [`${baseUrl}/api/v1/parts/${part}/atopile-package`, expect.objectContaining({ method: "GET", redirect: "error" })]));
  });

  it("reports auth failures separately from missing research and combines timeout with cancellation", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: "unauthorized" } }, { status: 401 }));
    expect(await firstAckResearch(cfg, { mpn: part })).toMatchObject({ isError: true, data: { http_status: 401 } });
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      fetcher.mockImplementationOnce(async (_url, init) => {
        expect(init?.signal?.aborted).toBe(false);
        controller.abort();
        init?.signal?.throwIfAborted();
        return Response.json(research);
      });
      expect(await firstAckResearch({ ...cfg, signal: controller.signal }, { mpn: part })).toMatchObject({ isError: true, data: { http_status: null } });
      expect(fetcher.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
      expect(timeout).toHaveBeenCalledWith(15_000);
    } finally {
      timeout.mockRestore();
    }
  });
});
