import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http";
import { fetchTyped, search } from "@/lib/keenable";

const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("KEENABLE_API_KEY", "test-key");
});
afterEach(() => {
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const sent = (call = 0) => {
  const [url, init] = fetchMock.mock.calls[call];
  return { url, headers: init?.headers as Record<string, string>, body: JSON.parse(init?.body as string) };
};

describe("keenable", () => {
  it("posts a search with the API key", async () => {
    fetchMock.mockResolvedValue(reply({ query: "q", results: [] }));
    await search("q", { maxResults: 1 });
    expect(sent().url).toBe("https://api.keenable.ai/v1/search");
    expect(sent().headers["X-API-Key"]).toBe("test-key");
    expect(sent().body).toEqual({ query: "q", max_results: 1 });
  });

  it("sends schema and max age, returns the results", async () => {
    fetchMock.mockResolvedValue(reply({ results: [{ url: "https://a", structured: { price: 1 } }] }));
    const schema = { type: "object" };
    const results = await fetchTyped<{ price: number }>(["https://a"], schema, { maxAgeHours: 24 });
    expect(results[0].structured?.price).toBe(1);
    expect(sent().url).toBe("https://api.keenable.ai/v1/fetch");
    expect(sent().body).toEqual({ urls: ["https://a"], content: { schema }, retrieval: { max_age_hours: 24 } });
  });

  it("retries 429 and 5xx", async () => {
    fetchMock
      .mockResolvedValueOnce(reply({}, 429))
      .mockResolvedValueOnce(reply({}, 503))
      .mockResolvedValueOnce(reply({ query: "q", results: [] }));
    await expect(search("q")).resolves.toEqual({ query: "q", results: [] });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry a 401", async () => {
    fetchMock.mockResolvedValue(reply({ code: "invalid_api_key" }, 401));
    await expect(search("q")).rejects.toBeInstanceOf(ApiError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
