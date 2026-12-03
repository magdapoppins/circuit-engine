import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PartAlternatives } from "@/components/firstack/PartAlternatives";
import { SiteNav } from "@/components/firstack/SiteNav";
import { BASIS } from "@/lib/library/interchange";

describe("product cohesion UI", () => {
  it("SiteNav links every primary Circuit Engine surface", () => {
    const html = renderToStaticMarkup(createElement(SiteNav, { current: "library" }));
    expect(html).toContain('aria-label="CIRCUIT ENGINE pages"');
    expect(html).toContain('href="/"');
    expect(html).toContain('href="/workstation"');
    expect(html).toContain('href="/library"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('href="/reader"');
    expect(html).toContain('href="/evidence"');
    expect(html).toContain('href="/account"');
    expect(html).toContain('href="/openapi.json"');
    expect(html).not.toContain('href="/pricing"');
  });

  it("keeps pricing reachable from account with routes back to the product", () => {
    const account = renderToStaticMarkup(createElement(SiteNav, { current: "account" }));
    const pricing = renderToStaticMarkup(createElement(SiteNav, { current: "pricing" }));
    expect(account).toContain('href="/pricing"');
    expect(pricing).toContain('aria-current="page" href="/pricing"');
    for (const html of [account, pricing]) {
      expect(html).toContain('href="/workstation"');
      expect(html).toContain('href="/library"');
    }
  });

  it("PartAlternatives prompts for a key when unauthenticated", () => {
    const html = renderToStaticMarkup(createElement(PartAlternatives, { mpn: "TMP1075", apiKey: "" }));
    expect(html).toContain("Compatible alternatives");
    expect(html).toContain("no credits charged");
  });

  it("PartAlternatives renders ranked alternatives with honest basis and library links", () => {
    const html = renderToStaticMarkup(
      createElement(PartAlternatives, {
        mpn: "TMP1075",
        apiKey: "pd_test",
        initial: {
          mpn: "TMP1075",
          basis: BASIS,
          alternatives: [
            {
              mpn: "TMP117",
              maker: "Texas Instruments",
              level: "functional",
              status: "proven",
              basis: BASIS,
              checks: [
                { name: "measures", result: "match", detail: "both temperature sensors" },
                { name: "address", result: "match", detail: "shared I2C address 0x48" },
                { name: "firmware", result: "differs", detail: "registers differ" },
              ],
            },
          ],
        },
      }),
    );
    expect(html).toContain('href="/library/TMP117"');
    expect(html).toContain("Texas Instruments");
    expect(html).toContain('data-level="functional"');
    expect(html).toContain("Compared on datasheet facts; not run.");
    expect(html).toContain('data-result="match"');
    expect(html).toContain('data-result="differs"');
  });
});
