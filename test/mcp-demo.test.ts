import { describe, expect, it } from "vitest";
import { firstAckAlternatives } from "@/lib/library/mcp";
import { firstAckCheck } from "@/mcp/check-tool";
import type { Config } from "@/mcp/client";

type Seen = { path: string; body: Record<string, unknown> | null };
function cfgWith(route: (path: string, body: Record<string, unknown> | null) => { status: number; body: unknown }): Config & { seen: Seen[] } {
  const seen: Seen[] = [];
  const fetchImpl: typeof fetch = async (url, init = {}) => {
    const path = new URL(String(url)).pathname;
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    seen.push({ path, body });
    const answer = route(path, body);
    return Response.json(answer.body, { status: answer.status });
  };
  return { baseUrl: "https://api.example.invalid", apiKey: "fixture-key", fetch: fetchImpl, seen };
}

describe("firstack_alternatives", () => {
  it("lists replacements best fit first, with the checks that are not a match and the basis", async () => {
    const cfg = cfgWith(() => ({
      status: 200,
      body: {
        mpn: "XT100",
        basis: "Compared on datasheet facts; not run.",
        alternatives: [
          { mpn: "XT200", level: "drop-in", status: "proven", checks: [{ name: "pins", result: "match", detail: "" }] },
          { mpn: "XT400", level: "functional", status: "not run", checks: [{ name: "package", result: "differs", detail: "" }] },
        ],
      },
    }));
    const out = await firstAckAlternatives(cfg, { mpn: "XT100" });
    expect(cfg.seen[0].path).toBe("/api/v1/parts/XT100/alternatives");
    expect(out.isError).toBe(false);
    expect(out.text).toContain("2 alternatives for XT100");
    expect(out.text).toContain("XT200: drop-in (library status proven); every stored fact matches");
    expect(out.text).toContain("XT400: functional (library status not run); package differs");
    expect(out.text).toContain("not run");
  });

  it("an unknown part is not an error, and points to firstack_kit", async () => {
    const out = await firstAckAlternatives(cfgWith(() => ({ status: 404, body: {} })), { mpn: "NOPE1" });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("firstack_kit");
  });
});

describe("firstack_check with a KiCad schematic", () => {
  const firmware = [{ path: "sketch.ino", content: "void setup(){}" }];

  it("imports the schematic for free, then checks the netlist it returned", async () => {
    const cfg = cfgWith((path) => path === "/api/v1/import/schematic"
      ? { status: 200, body: { netlist: "(export (version D))", components: [], nets: [], warnings: [] } }
      : { status: 200, body: { check: { verdict: "contact", summary: "First contact at 0x48.", findings: [] }, ledger: { credits: 20, reversed: false, debit_tx: "cct_1" } } });
    const out = await firstAckCheck(cfg, { schematic: "(kicad_sch (version 20231120))", firmware_files: firmware, parts: { U3: "TMP117" } });
    expect(cfg.seen.map((s) => s.path)).toEqual(["/api/v1/import/schematic", "/api/v1/check"]);
    expect(cfg.seen[0].body).toMatchObject({ schematic: "(kicad_sch (version 20231120))" });
    expect(cfg.seen[1].body).toMatchObject({ netlist: "(export (version D))", parts: { U3: "TMP117" } });
    expect(out.isError).toBe(false);
    expect(out.text).toContain("Charged 20 credits.");
  });

  it("a schematic the import refuses stops before any paid check", async () => {
    const cfg = cfgWith(() => ({ status: 422, body: { error: { code: "schematic_not_imported", message: "hierarchical sheets are not supported" } } }));
    const out = await firstAckCheck(cfg, { schematic: "(kicad_sch)", firmware_files: firmware, parts: { U3: "TMP117" } });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("hierarchical sheets are not supported");
    expect(cfg.seen.map((s) => s.path)).toEqual(["/api/v1/import/schematic"]);
  });

  it("a netlist still wins over a schematic, so existing calls are unchanged", async () => {
    const cfg = cfgWith(() => ({ status: 200, body: { check: { verdict: "no_contact", summary: "NACK at 0x48.", findings: [] }, ledger: { credits: 20, reversed: true, debit_tx: "cct_2" } } }));
    await firstAckCheck(cfg, { netlist: "(export)", schematic: "(kicad_sch)", firmware_files: firmware, parts: { U3: "TMP117" } });
    expect(cfg.seen.map((s) => s.path)).toEqual(["/api/v1/check"]);
  });
});
