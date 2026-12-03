// The component library: the read model over the kit store, the repo's stored kits and the ledger; the part API;
// correction proposals that are stored, never applied, and re-checked by a sandboxed gate run.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getDownload } from "@/app/api/v1/parts/[mpn]/download/route";
import { GET as getProposals, POST as postProposal } from "@/app/api/v1/parts/[mpn]/proposals/route";
import { GET as getOne } from "@/app/api/v1/parts/[mpn]/route";
import { GET as getList } from "@/app/api/v1/parts/route";
import { settleKitJob } from "@/lib/kit/billing";
import type { KitJob } from "@/lib/kit/job";
import * as ledger from "@/lib/ledger";
import { flattenFacts, measuresOf } from "@/lib/library/facts";
import { filterParts } from "@/lib/library/filter";
import { firstAckPart, firstAckParts } from "@/lib/library/mcp";
import { addProposal, applyCorrection, listProposals, recheckProposal } from "@/lib/library/proposals";
import { getPart, listParts, loadPart, SIMULATED } from "@/lib/library/read";
import type { Part, PartSummary, Proposal } from "@/lib/library/types";
import { zip } from "@/lib/library/zip";
import { BASE, fakeCreem } from "./fake-creem";

const FIXTURE = join(process.cwd(), "test/fixtures/orderkey/kit/TMP1075/base.json");
const globals = globalThis as unknown as { partsDeskDb?: { close(): void }; partsDeskPacks?: unknown };
let root: string;
let hasCompiler = true;
try {
  execFileSync("g++", ["--version"], { stdio: "ignore" });
} catch {
  hasCompiler = false;
}

beforeEach(() => {
  vi.stubGlobal("fetch", fakeCreem().fetchMock);
  vi.stubEnv("CREEM_API_KEY", "test-key");
  vi.stubEnv("CREEM_API_BASE", BASE);
  vi.stubEnv("DATABASE_PATH", ":memory:");
  root = mkdtempSync(join(tmpdir(), "library-"));
  vi.stubEnv("KIT_OUT_ROOT", root);
  vi.stubEnv("ATO_CMD", "/nonexistent/ato");
  vi.stubEnv("PIO_CMD", "true");
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  delete globals.partsDeskPacks;
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Puts the TMP1075 kit into the kit store, with a passing gate run recorded beside it. */
function storeKit(run: "pass" | "fail" | "none" = "pass") {
  const dir = join(root, "kit", "TMP1075");
  mkdirSync(join(dir, "run"), { recursive: true });
  cpSync(FIXTURE, join(dir, "base.json"));
  if (run === "none") return;
  const pass = run === "pass";
  const part = (reason: string) => ({ pass, reason });
  writeFileSync(join(dir, "run", "evidence.json"), JSON.stringify({
    mpn: "TMP1075", proven: pass, verdict: pass ? "proven against the datasheet in simulation, 2026-12-03: the generated driver reached the part at 0x48" : "not proven: first contact failed: no ACK at 0x48",
    address: "0x48", date: "2026-12-03", datasheet_url: "https://ti.com/lit/ds/symlink/tmp1075.pdf", simulated: "older wording that must not be shown",
    gate: {
      compile: part("builds"), checks: part("9 checks pass"),
      firstContact: { ...part("reached the part at 0x48"), transactions: [{ direction: "W", address: 0x48, ack: pass, bytes: "00" }, { direction: "R", address: 0x48, ack: pass, bytes: "19 00" }] },
      examples: { ...part("14 of 14"), passed: pass ? 14 : 0, total: 14 },
    },
  }));
}

async function customerWith(credits: number) {
  const customer = await ledger.ensureCustomer(`c${Math.random()}@example.com`);
  if (credits > 0) await ledger.grant(customer.id, credits, `seed-${customer.id}`);
  return customer;
}

/** One finished kit run in the ledger, settled the way the kit route settles it. */
async function ledgerRun(customerId: string, id: string, proven: boolean, mutate?: string) {
  const charged = await ledger.charge(customerId, id, 100, { kind: "kit", input: { mpn: "TMP1075", ...(mutate ? { mutate } : {}) }, status: "running" });
  expect(charged.ok).toBe(true);
  await settleKitJob({ id, status: "done", proven, verdict: proven ? "proven" : "not proven: first contact failed: no ACK at 0x48", error: null, result: null, mpn: "TMP1075" } as unknown as KitJob);
}

const request = (path: string, key?: string, body?: unknown) =>
  new Request(`http://localhost${path}`, { method: body === undefined ? "GET" : "POST", headers: key ? { "x-api-key": key } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
const at = (mpn: string) => ({ params: Promise.resolve({ mpn }) });

describe("read model", () => {
  it("lists every kit stored in the repo, and parts without a kit only when they were run", () => {
    const parts = listParts();
    const byMpn = new Map(parts.map((part) => [part.mpn, part]));
    const expected = [...readdirSync("hw/generated"), ...readdirSync("docs/driver-results/run1"), "TMP117", "TMP1075"];
    for (const mpn of expected) expect(byMpn.has(mpn), mpn).toBe(true);
    // A part with no kit is there because the fleet run recorded a verdict for it.
    const bme = byMpn.get("BME280")!;
    expect(bme).toMatchObject({ has_kit: false, status: "cannot judge", runs: 1, maker: "Bosch" });
    expect(parts.every((part) => part.has_kit || part.runs > 0)).toBe(true);
    expect(byMpn.get("TMP1075")).toMatchObject({ status: "proven", maker: "Texas Instruments", category: "temperature", has_kit: true });
    expect(byMpn.get("TMP1075")!.address).toMatch(/^0x48 \(/);
    expect(byMpn.get("STCC4")!.status).toBe("not proven");
    expect(getPart("STCC4")!.driver.files.map((file) => file.path)).toContain("DeviceX.cpp");
    expect(getPart("MPU6050")!.run_history).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "driver", outcome: "not proven", detail: expect.stringContaining("worked example") })]));
    expect(parts[0].status).toBe("proven");
    for (const part of parts) expect(part.price).toEqual({ kit: { credits: 100, eur: 9.5 }, check: { credits: 20, eur: 1.9 } });
  });

  it("reads none of the repo when LIBRARY_REPO_ROOT is empty", () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    expect(listParts()).toEqual([]);
    storeKit("none");
    expect(listParts().map((part) => [part.mpn, part.status])).toEqual([["TMP1075", "not run"]]);
  });

  it("includes partial run evidence without inventing a stored kit", () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    const dir = join(root, "kit-attempts", "OPT4001");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "evidence.json"), JSON.stringify({ partial: true, proven: false, verdict: "no driver could be compiled" }));
    expect(getPart("OPT4001")).toMatchObject({ status: "not proven", has_kit: false, gate: { origin: "last incomplete kit attempt" }, run_history: [{ id: "last-attempt" }] });
  });

  it("takes status, gate evidence and the bus trace from the stored kit's last run", () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    storeKit("pass");
    const part = getPart("tmp1075") as Part;
    expect(part.status).toBe("proven");
    expect(part.origins).toEqual(["kit store"]);
    expect(part.gate).toMatchObject({ proven: true, address: "0x48", examples: { passed: 14, total: 14 }, simulated: SIMULATED });
    expect(part.gate!.parts.map((gate) => gate.name)).toEqual(["compile", "checks", "first contact", "examples"]);
    expect(part.gate!.trace).toEqual([{ direction: "W", address: "0x48", ack: true, bytes: "00" }, { direction: "R", address: "0x48", ack: true, bytes: "19 00" }]);
    expect(part.last_pass_trace).toEqual(part.gate!.trace);
    expect(JSON.stringify(part)).not.toMatch(/emulated|older wording/i);
    expect(part.driver.files.map((file) => file.path)).toContain("DeviceX.cpp");
    expect(part.driver.released).toBe(false);
    expect(part.circuit?.svg).toContain("<svg");
    expect(part.run_history.map((run) => [run.id, run.kind, run.outcome]).sort()).toEqual([["driver-0", "driver", "proven"], ["stored-run", "kit", "proven"]]);
    storeKit("fail");
    expect(getPart("TMP1075")).toMatchObject({ status: "not proven", gate: { proven: false } });
    expect(getPart("NOPE123")).toBeNull();
  });

  it("gives every fact its source and marks how it was agreed", () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    storeKit("pass");
    const part = getPart("TMP1075")!;
    expect(part.facts.length).toBeGreaterThan(40);
    for (const fact of part.facts) expect(fact.source.url, fact.key).toBe("https://ti.com/lit/ds/symlink/tmp1075.pdf");
    const fact = (key: string) => part.facts.find((candidate) => candidate.key === key)!;
    expect(fact("meas:temperature:scale")).toMatchObject({ value: "0.0625", unit: "°C", agreed: "settled by run", correctable: true });
    expect(fact("example:1")).toMatchObject({ value: "0.0625", agreed: "settled by run" });
    expect(fact("example:1").source.section).toBe("worked example for temperature, raw 0x0010");
    expect(fact("supply:min")).toMatchObject({ value: "1.62", unit: "V", agreed: "votes" });
    expect(fact("disputed:circuit:package")).toMatchObject({ agreed: "disputed", correctable: false, seen: ["SOIC8", "SOIC8VSSOP8WSON8", "SOICVSSOPWSON"] });
    expect(part.facts_count).toEqual({ agreed: part.facts.length - 1, disputed: 1 });
    // Without a passing run nothing is "settled by run".
    rmSync(join(root, "kit", "TMP1075", "run"), { recursive: true });
    expect(getPart("TMP1075")!.facts.some((candidate) => candidate.agreed === "settled by run")).toBe(false);
    expect(flattenFacts(null, null)).toEqual([]);
    expect(measuresOf(null)).toEqual({ measures: [], category: "not read" });
  });

  it("shows a customer their own runs with the credit line and ledger rows", async () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    storeKit("pass");
    const customer = await customerWith(300);
    const other = await customerWith(300);
    await ledgerRun(customer.id, "kit_00000000000000a1", true);
    await ledgerRun(customer.id, "kit_00000000000000a2", false, "flip-strap");
    const runs = getPart("TMP1075", { customerId: customer.id })!.run_history.filter((run) => run.kind === "kit");
    expect(runs).toHaveLength(2);
    const passed = runs.find((run) => run.id === "kit_00000000000000a1")!;
    expect(passed).toMatchObject({ outcome: "proven", credit_line: "charged 100 on pass" });
    expect(passed.ledger).toMatchObject([{ kind: "debit", amount: 100 }]);
    const failed = runs.find((run) => run.id === "kit_00000000000000a2")!;
    expect(failed.outcome).toBe("not proven");
    expect(failed.credit_line).toMatch(/^reversed: .*no ACK at 0x48/);
    expect(failed.detail).toContain("(break: flip-strap)");
    expect(failed.ledger.map((row) => row.kind)).toEqual(["debit", "reverse"]);
    expect(getPart("TMP1075", { customerId: customer.id })!.driver.released).toBe(true);
    // Another customer sees neither the rows nor the files.
    const theirs = getPart("TMP1075", { customerId: other.id })!;
    expect(theirs.run_history.filter((run) => run.kind === "kit").map((run) => run.id)).toEqual(["stored-run"]);
    expect(theirs.driver.released).toBe(false);
  });

  it("filters the catalogue by part number, function, status and category", () => {
    const parts = listParts();
    expect(filterParts(parts, { q: "tmp10" }).map((part) => part.mpn)).toEqual(["TMP1075"]);
    expect(filterParts(parts, { q: "humidity" }).map((part) => part.mpn)).toEqual(expect.arrayContaining(["SHT40", "HDC3020"]));
    expect(filterParts(parts, { status: "proven" }).every((part) => part.status === "proven")).toBe(true);
    expect(filterParts(parts, { category: "motion" }).map((part) => part.mpn)).toEqual(["MPU6050"]);
    expect(filterParts(parts, { q: "zzz" })).toEqual([]);
  });
});

describe("corrections", () => {
  it("applies a correction to a copy only, and refuses what a run cannot judge", () => {
    const { spec, circuit_facts } = loadPart("TMP1075")!;
    const before = JSON.stringify([spec, circuit_facts]);
    const scale = applyCorrection(spec!, circuit_facts, "meas:temperature:scale", "0.0627");
    expect(typeof scale).toBe("object");
    if (typeof scale === "object") expect(scale.spec.measurements[0].conversion).toMatchObject({ scale_numerator: 0.0627, scale_denominator: 1 });
    const address = applyCorrection(spec!, circuit_facts, "address:0", "0x49");
    if (typeof address === "object") expect(address.circuit_facts!.address_table[0].address).toBe(0x49);
    else throw new Error(address);
    expect(JSON.stringify([spec, circuit_facts])).toBe(before);
    expect(applyCorrection(spec!, circuit_facts, "circuit:package", "SOIC-8")).toMatch(/does not exercise/);
    expect(applyCorrection(spec!, circuit_facts, "supply:min", "about two")).toMatch(/not a number/);
    expect(applyCorrection(spec!, circuit_facts, "address:0", "0x99")).toMatch(/between 0x08 and 0x77/);
  });

  it("stores a proposal without touching the agreed facts", () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    storeKit("pass");
    const base = readFileSync(join(root, "kit", "TMP1075", "base.json"), "utf8");
    const facts = JSON.stringify(getPart("TMP1075")!.facts);
    const proposal = addProposal({ mpn: "tmp1075", fact_key: "supply:min", current: "1.62", proposed: "1.7", source_url: "https://ti.com/lit/ds/symlink/tmp1075.pdf", page: "5" });
    expect(proposal).toMatchObject({ mpn: "TMP1075", status: "proposed", recheck: null, page: "5" });
    expect(listProposals("TMP1075")).toEqual([proposal]);
    const after = getPart("TMP1075")!;
    expect(after.proposals).toEqual([proposal]);
    expect(JSON.stringify(after.facts)).toBe(facts);
    expect(readFileSync(join(root, "kit", "TMP1075", "base.json"), "utf8")).toBe(base);
    expect(JSON.parse(readFileSync(join(root, "library", "proposals.json"), "utf8"))).toHaveLength(1);
  });

  it.skipIf(!hasCompiler)("re-checks a correction with a sandboxed gate run and leaves the store alone", async () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    storeKit("pass");
    const kit = loadPart("TMP1075")!;
    const stored = readFileSync(join(root, "kit", "TMP1075", "base.json"), "utf8");
    const propose = (fact_key: string, proposed: string) => addProposal({ mpn: "TMP1075", fact_key, current: "", proposed, source_url: "https://example.com/ds.pdf" });

    // A scale the driver was not written for: the oracle vectors of the corrected model reject the stored driver.
    const scale = await recheckProposal(propose("meas:temperature:scale", "0.0627"), kit);
    expect(scale.recheck).toMatchObject({ outcome: "no longer passes", baseline: { proven: true }, corrected: { proven: false } });
    // A timing the stored driver already satisfies.
    const timing = await recheckProposal(propose("timing:conversion", "26"), kit);
    expect(timing.recheck).toMatchObject({ outcome: "still passes", baseline: { proven: true }, corrected: { proven: true, examples: { passed: 14, total: 14 } } });
    expect(timing.recheck!.detail).toContain("agreed fact is unchanged");
    // A fact no run exercises is not judged.
    const pkg = await recheckProposal(propose("circuit:package", "SOIC-8"), kit);
    expect(pkg.recheck).toMatchObject({ outcome: "cannot judge", baseline: null });

    expect(readFileSync(join(root, "kit", "TMP1075", "base.json"), "utf8")).toBe(stored);
    expect(readdirSync(join(root, "kit", "TMP1075")).sort()).toEqual(["base.json", "run"]);
    expect(listProposals("TMP1075").every((proposal: Proposal) => proposal.status === "proposed" && proposal.recheck)).toBe(true);
    expect(getPart("TMP1075")!.facts.find((fact) => fact.key === "meas:temperature:scale")!.value).toBe("0.0625");
  });

  it("does not run a correction unless these driver files compiled for ESP32", async () => {
    const proposal = addProposal({ mpn: "TMP1075", fact_key: "supply:min", current: "1.62", proposed: "1.7", source_url: "https://example.com/ds.pdf" });
    const run = vi.fn();
    const kit = { ...loadPart("TMP1075")!, driverBuild: null };
    expect((await recheckProposal(proposal, kit, run)).recheck).toMatchObject({ outcome: "cannot judge", detail: expect.stringContaining("successful ESP32 build") });
    expect(run).not.toHaveBeenCalled();
  });

  it("cannot judge a part without a stored driver", async () => {
    const proposal = addProposal({ mpn: "TMP117", fact_key: "supply:min", current: "1.8", proposed: "1.7", source_url: "https://example.com/ds.pdf" });
    const run = vi.fn();
    expect((await recheckProposal(proposal, loadPart("TMP117")!, run)).recheck).toMatchObject({ outcome: "cannot judge" });
    expect(run).not.toHaveBeenCalled();
  });
});

describe("part API", () => {
  it("needs a customer key and serves the same read model", async () => {
    expect((await getList(request("/api/v1/parts"))).status).toBe(401);
    expect((await getOne(request("/api/v1/parts/TMP1075"), at("TMP1075"))).status).toBe(401);
    const customer = await customerWith(0);
    const list = await getList(request("/api/v1/parts?status=proven&q=temperature", customer.api_key));
    expect(list.status).toBe(200);
    const body = (await list.json()) as { parts: PartSummary[]; count: number; total: number; categories: string[] };
    expect(body.parts.map((part) => part.mpn)).toEqual(expect.arrayContaining(["TMP117", "TMP1075"]));
    expect(body.count).toBe(body.parts.length);
    expect(body.total).toBeGreaterThan(body.count);
    expect(body.categories).toContain("temperature");
    const one = await getOne(request("/api/v1/parts/tmp1075", customer.api_key), at("tmp1075"));
    expect(((await one.json()) as { part: Part }).part).toEqual(JSON.parse(JSON.stringify(getPart("TMP1075", { customerId: customer.id }))));
    expect((await getOne(request("/api/v1/parts/NOPE123", customer.api_key), at("NOPE123"))).status).toBe(404);
  });

  it("stores a proposal through POST and never applies it", async () => {
    const customer = await customerWith(0);
    const path = "/api/v1/parts/TMP1075/proposals";
    expect((await postProposal(request(path, undefined, {}), at("TMP1075"))).status).toBe(401);
    const bad = async (body: unknown) => (await postProposal(request(path, customer.api_key, body), at("TMP1075"))).status;
    expect(await bad({ fact_key: "nope", value: "1", source_url: "https://example.com/a.pdf" })).toBe(400);
    expect(await bad({ fact_key: "supply:min", value: "", source_url: "https://example.com/a.pdf" })).toBe(400);
    expect(await bad({ fact_key: "supply:min", value: "1.7", source_url: "page 5" })).toBe(400);
    expect((await postProposal(request("/api/v1/parts/NOPE123/proposals", customer.api_key, {}), at("NOPE123"))).status).toBe(404);
    const created = await postProposal(request(path, customer.api_key, { fact_key: "supply:min", value: 1.7, source_url: "https://ti.com/lit/ds/symlink/tmp1075.pdf", page: 5 }), at("TMP1075"));
    expect(created.status).toBe(201);
    const { proposal, applied } = (await created.json()) as { proposal: Proposal; applied: boolean };
    expect(applied).toBe(false);
    expect(proposal).toMatchObject({ fact_key: "supply:min", current: "1.62", proposed: "1.7", page: "5", status: "proposed" });
    const listed = (await (await getProposals(request(path, customer.api_key), at("TMP1075"))).json()) as { proposals: Proposal[] };
    expect(listed.proposals).toEqual([proposal]);
    expect(getPart("TMP1075")!.facts.find((fact) => fact.key === "supply:min")!.value).toBe("1.62");
    expect((await postProposal(request(path, customer.api_key, { recheck: "prop_missing" }), at("TMP1075"))).status).toBe(404);
  });

  it("releases the zip only with a kept debit for the part", async () => {
    vi.stubEnv("LIBRARY_REPO_ROOT", "");
    storeKit("pass");
    const customer = await customerWith(200);
    const path = "/api/v1/parts/TMP1075/download";
    expect((await getDownload(request(path), at("TMP1075"))).status).toBe(401);
    const refused = await getDownload(request(path, customer.api_key), at("TMP1075"));
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: { code: string } }).error.code).toBe("files_not_released");
    await ledgerRun(customer.id, "kit_00000000000000b1", true);
    const released = await getDownload(request(path, customer.api_key), at("TMP1075"));
    expect(released.status).toBe(200);
    expect(released.headers.get("content-type")).toBe("application/zip");
    const bytes = Buffer.from(await released.arrayBuffer());
    expect(bytes.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    for (const name of ["driver/DeviceX.cpp", "circuit/circuit.ato", "circuit/circuit.svg", "facts.json"]) expect(bytes.includes(Buffer.from(name)), name).toBe(true);
    expect((await getDownload(request("/api/v1/parts/NOPE123/download", customer.api_key), at("NOPE123"))).status).toBe(404);
  });

  it("answers the MCP tools firstack_parts and firstack_part from the same routes", async () => {
    const customer = await customerWith(0);
    const viaRoutes = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const call = new Request(url, init);
      const one = /^\/api\/v1\/parts\/([^/]+)$/.exec(url.pathname);
      return one ? getOne(call, at(decodeURIComponent(one[1]))) : getList(call);
    }) as typeof fetch;
    const cfg = { baseUrl: "http://localhost", apiKey: customer.api_key, fetch: viaRoutes };
    const list = await firstAckParts(cfg, { q: "temperature", status: "proven" });
    expect(list.isError).toBe(false);
    expect(list.text).toMatch(/TMP1075: proven; temperature; 0x48/);
    const part = await firstAckPart(cfg, { mpn: "tmp1075" });
    expect(part.text).toMatch(/^TMP1075 \(Texas Instruments\): proven\./);
    expect(part.text).toContain("1 disputed (package)");
    expect((part.data as unknown as Part).circuit?.svg).toBeNull();
    expect((part.data as unknown as Part).facts.length).toBeGreaterThan(40);
    expect((await firstAckPart(cfg, { mpn: "NOPE123" })).data).toMatchObject({ status: "not_in_library" });
    expect((await firstAckParts({ ...cfg, apiKey: "wrong" })).isError).toBe(true);
  });

  it("writes a zip other tools can read", () => {
    const bytes = zip([{ path: "a/b.txt", content: "hello" }, { path: "c.txt", content: "" }]);
    expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
    const end = bytes.subarray(bytes.length - 22);
    expect(end.readUInt32LE(0)).toBe(0x06054b50);
    expect(end.readUInt16LE(10)).toBe(2);
    expect(bytes.readUInt32LE(end.readUInt32LE(16))).toBe(0x02014b50);
    expect(bytes.readUInt32LE(14)).toBe(0x3610a686); // CRC-32 of "hello"
  });
});
