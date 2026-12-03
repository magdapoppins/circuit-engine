import { afterEach, describe, expect, it, vi } from "vitest";
import { datasheetRevision } from "../src/lib/kit/model";

const ti = {
  mpn: "TMP117",
  manufacturer: "Texas Instruments",
  datasheet_url: "https://example.invalid/old-tmp117.pdf",
  datasheet_revision: "SNOSD82D – JUNE 2018 – REVISED SEPTEMBER 2022",
};
const sht = {
  mpn: "SHT40",
  manufacturer: "Sensirion",
  datasheet_url: "https://sensirion.com/media/documents/33FD6951/6555C40E/Sensirion_Datasheet_SHT4x.pdf",
  datasheet_revision: "Version 6.4 – November 2023",
};
const tiUrl = "https://www.ti.com/lit/ds/symlink/tmp117.pdf";
const shtUrl = "https://sensirion.com/resource/datasheet/sht4x";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("datasheet revision evidence", () => {
  it("uses TI's printed revised date, not the initial publication date", async () => {
    const reader = vi.fn(async () => "TMP117\n   SNOSD82E – JUNE 2018 – REVISED JUNE 14, 2024\n");
    const result = await datasheetRevision(ti, reader);
    expect(reader).toHaveBeenCalledExactlyOnceWith(tiUrl);
    expect(result).toMatchObject({
      read_revision: "SNOSD82D", read_date: "2022-09", canonical_url: tiUrl,
      canonical_revision: "SNOSD82E", canonical_date: "2024-06-14", newer: true,
    });
  });

  it("keeps a date-only TI extraction but does not infer a revision from it", async () => {
    const result = await datasheetRevision({ ...ti, datasheet_revision: "REVISED SEPTEMBER 2022" },
      async () => "SNOSD82E – JUNE 2018 – REVISED 14 June 2024");
    expect(result).toMatchObject({ read_revision: null, read_date: "2022-09", canonical_date: "2024-06-14", newer: null });
  });

  it("uses the publication date on an initial TI issue", async () => {
    const result = await datasheetRevision({ ...ti, datasheet_revision: "SNOSD82 – JUNE 2018" },
      async () => "SNOSD82A – JUNE 2018 – REVISED JULY 2018");
    expect(result).toMatchObject({ read_revision: "SNOSD82", read_date: "2018-06", newer: true });
  });

  it("compares the two Sensirion versions using their document date", async () => {
    const reader = vi.fn(async () => "   www.sensirion.com      Version 7.3 – June 2026       1/22\n");
    const result = await datasheetRevision(sht, reader);
    expect(reader).toHaveBeenCalledExactlyOnceWith(shtUrl);
    expect(result).toMatchObject({
      read_revision: "6.4", read_date: "2023-11", canonical_url: shtUrl,
      canonical_revision: "7.3", canonical_date: "2026-06", newer: true,
    });
  });

  it.each(["6.4", "6.3"])("does not mark an equal or older version (%s) newer", async (version) => {
    const result = await datasheetRevision(sht, async () => `Version ${version} – November 2023`);
    expect(result.newer).toBe(false);
  });

  it("compares dotted versions numerically, not as decimal fractions", async () => {
    const result = await datasheetRevision(sht, async () => "Version 6.10 – December 2023");
    expect(result.newer).toBe(true);
  });

  it("does not compare different TI document identifiers", async () => {
    const result = await datasheetRevision(ti, async () => "SBOS854F – MARCH 2018 – REVISED JUNE 2024");
    expect(result).toMatchObject({ canonical_revision: "SBOS854F", canonical_date: "2024-06", newer: null });
    expect(result.note).toMatch(/unknown/i);
  });

  it("does not report a comparison when date and version ordering disagree", async () => {
    const result = await datasheetRevision(sht, async () => "Version 7.3 – June 2022");
    expect(result.newer).toBeNull();
  });

  it("keeps partial evidence and does not invent a date when the PDF only prints a version", async () => {
    const result = await datasheetRevision({ ...sht, datasheet_revision: null }, async () => "Version 7.3");
    expect(result).toMatchObject({
      read_revision: null, read_date: null, canonical_revision: "7.3", canonical_date: null, newer: null,
    });
    expect(result.note).toMatch(/unknown/i);
  });

  it.each([
    ["Fetch failed", async (): Promise<string> => { throw new Error("offline"); }],
    ["Unrecognized text", async (): Promise<string> => "TMP117\nReceived on December 3, 2026"],
  ] as const)("keeps read-side evidence if canonical evidence is unavailable: %s", async (_label, reader) => {
    const result = await datasheetRevision(ti, reader);
    expect(result).toMatchObject({
      read_revision: "SNOSD82D", read_date: "2022-09", canonical_url: tiUrl,
      canonical_revision: null, canonical_date: null, newer: null,
    });
    expect(result.note).toMatch(/unknown/i);
  });

  it.each([
    { ...ti, mpn: "TMP117/../../evil" },
    { ...ti, mpn: "TMP117%2f" },
    { ...ti, mpn: "TMP117\n" },
    { ...ti, mpn: "TMP117-Q1" }, // A distinct document, not a package alias to strip.
    { ...ti, manufacturer: "Texas Instruments.example.invalid" },
    { ...sht, mpn: "SHT45-AD1B" }, // Not mapped to the plain SHT4x family PDF.
    { ...sht, mpn: "UNKNOWN" },
  ])("skips unsafe or unmapped maker/part pairs (%j)", async (spec) => {
    const reader = vi.fn(async () => "");
    const result = await datasheetRevision(spec, reader);
    expect(reader).not.toHaveBeenCalled();
    expect(result).toMatchObject({ canonical_url: null, canonical_revision: null, canonical_date: null, newer: null });
    expect(result.note).toMatch(/unknown/i);
  });

  it.each(["https://example.invalid/a.pdf", "http://sensirion.com/media/documents/ABC/DEF/a.pdf",
    "https://sensirion.com/not-the-pdf"]) ("will not follow an unapproved redirect (%s)", async (location) => {
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
    vi.stubGlobal("fetch", fetch);
    expect((await datasheetRevision(sht)).newer).toBeNull();
    expect(fetch).toHaveBeenCalledExactlyOnceWith(shtUrl, expect.objectContaining({ redirect: "manual" }));
  });

  it("permits the known Sensirion media redirect but does not follow a second redirect", async () => {
    const location = "https://sensirion.com/media/documents/33FD6951/6555C40E/Sensirion_Datasheet_SHT4x.pdf";
    const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { location } }));
    vi.stubGlobal("fetch", fetch);
    expect((await datasheetRevision(sht)).newer).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch).toHaveBeenNthCalledWith(2, location, expect.objectContaining({ redirect: "manual" }));
  });

  it("aborts a stalled download and reports unknown", async () => {
    vi.useFakeTimers();
    const aborted = vi.fn();
    vi.stubGlobal("fetch", (_url: string, { signal }: RequestInit) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener("abort", () => { aborted(); reject(signal.reason); }, { once: true });
    }));
    const pending = datasheetRevision(ti);
    await vi.advanceTimersByTimeAsync(10_000);
    expect((await pending).newer).toBeNull();
    expect(aborted).toHaveBeenCalledOnce();
  });

  it("cancels a streamed response that exceeds the byte limit without a Content-Length", async () => {
    let chunks = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (++chunks > 18) controller.close();
        else controller.enqueue(new Uint8Array(1024 * 1024));
      },
      cancel,
    });
    vi.stubGlobal("fetch", async () => new Response(stream));
    expect((await datasheetRevision(ti)).newer).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
