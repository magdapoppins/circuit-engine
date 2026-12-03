import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb, type Db } from "@/lib/db";
import type { Evidence } from "@/lib/driver/run";
import type { Spec } from "@/lib/driver/spec";
import { buildCircuit } from "@/lib/kit/circuit";
import type { CircuitFacts } from "@/lib/kit/facts";
import type { KitEvidence } from "@/lib/kit/kit";
import { getAtopilePackage } from "@/lib/library/atopile-package";
import { getResearch, renderPrompt } from "@/lib/library/research";

// Stand in for the imported receipt; hash just the freshly rendered test files, not a checked-in package.
const receipt = vi.hoisted(() => ({
  part: "TMP1075", datasheet_revision: "SBOS854F", artifact_root: "packages/ti-tmp1075",
  ato_version: "0.15.9", command: "ato build --target post-instantiation-design-check --build example packages/ti-tmp1075",
  checked_on: "2026-12-03", exit_code: 0, observed: ["Synthetic test receipt"],
  sha256: {} as Record<string, string>, scope: "Synthetic electrical-only receipt, not a real build result.",
}));
vi.mock("../docs/notes/mcp-atopile-receipt.json", () => ({ default: receipt }));

const mpn = "TMP1075";
const url = "https://ti.com/lit/ds/symlink/tmp1075.pdf";
const base = JSON.parse(readFileSync(new URL("./fixtures/orderkey/kit/TMP1075/base.json", import.meta.url), "utf8")) as {
  mpn: string; spec: Spec; circuit_facts: CircuitFacts; files: { path: string; content: string }[]; driver_evidence: Evidence;
};
const generator = { provider: "stored-test-provider", model: "chosen-driver-model", seconds: 1 };
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const circuit = buildCircuit(base.spec, base.circuit_facts);
const globals = globalThis as typeof globalThis & { partsDeskDb?: Db };
let root: string;
const writeJson = (relative: string, value: unknown) => {
  const path = join(root, relative);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};
const writeBase = (withGenerator = false) => writeJson("kit/TMP1075/base.json", {
  ...base, driver_evidence: { ...base.driver_evidence, generator: withGenerator ? generator : undefined },
});
const writeRun = (patch: Partial<KitEvidence> & { partial?: boolean } = {}) => writeJson("kit/TMP1075/run/evidence.json", {
  mpn, mutate: null, mutation_applied: null, proven: true, verdict: "proven in stored simulation", failed: [],
  address: "0x48", datasheet_url: url, date: "2026-12-03", seconds: { total: 0, driver: 0, circuit_facts: 0, gates: 0 },
  keenable_usd: { driver: 0, circuit: 0, total: 0 }, out_dir: join(root, "kit/TMP1075/run"), simulated: "stored simulator",
  strength: null, ...patch,
} satisfies KitEvidence & { partial?: boolean });
const fetchMock = vi.fn(() => { throw new Error("Stored evidence must not use the network"); });

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "firstack-research-"));
  vi.stubEnv("DATABASE_PATH", ":memory:");
  vi.stubEnv("KIT_OUT_ROOT", root);
  vi.stubEnv("LIBRARY_REPO_ROOT", root);
  vi.stubEnv("DRIVER_LLM_MODEL", "unrelated-runtime-model");
  vi.spyOn(process, "cwd").mockReturnValue(root);
  fetchMock.mockClear();
  vi.stubGlobal("fetch", fetchMock);
  receipt.sha256 = { "ato.yaml": sha256("stale manifest"), "tmp1075.ato": sha256("stale module") };
});

afterEach(() => {
  globals.partsDeskDb?.close();
  delete globals.partsDeskDb;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(root, { recursive: true, force: true });
  expect(fetchMock).not.toHaveBeenCalled();
});

function seedKeptDebit() {
  const db = getDb();
  db.exec(`
    INSERT INTO customers (id, api_key) VALUES ('tenant-paid', 'private-key'), ('tenant-other', 'other-key');
    INSERT INTO items (id, customer_id, kind, input_json, status, charged, verdict_json)
      VALUES ('private-kit-job', 'tenant-paid', 'kit', '{"mpn":"TMP1075"}', 'done', 1, '{"secret":"tenant-only-history"}');
    INSERT INTO ledger (id, customer_id, item_id, kind, amount)
      VALUES ('private-ledger-row', 'tenant-paid', 'private-kit-job', 'debit', -100);
  `);
  return db;
}

describe("stored TMP1075 research evidence", () => {
  it("does not upgrade library, missing, mutated, partial or mismatched records to a proven kit", async () => {
    async function expectNotProven() {
      const research = getResearch(mpn)!;
      expect(research).toMatchObject({
        verdict: "not_proven", meaning: null, simulation: null, selected_address: null, wiring: [],
        provenance: { evidence: "stored library", driver_generator: null }, files: { released: false, atopile_package: null },
      });
      expect(research.address_table).toHaveLength(32);
      expect(research.next_prompt).toContain("Do not select wiring or firmware constants yet");
      expect(research).not.toHaveProperty("bus_advisory");
      expect(await getAtopilePackage(mpn)).toBeNull();
    }

    writeJson("test/fixtures/orderkey/kit/TMP1075/base.json", base);
    writeJson("docs/driver-results/run1/TMP1075/evidence.json", {
      ...base.driver_evidence, proven: true, generator: { ...generator, model: "unselected-library-model" },
    });
    await expectNotProven(); // A passing driver record is not a matching kit run.
    writeBase();
    await expectNotProven(); // No run.
    writeRun();
    await expectNotProven(); // Run evidence without its circuit snapshot.
    writeJson("kit/TMP1075/run/circuit.json", { ...circuit, fetched_at: "2000-01-01" });
    await expectNotProven(); // Stale circuit snapshot.
    writeJson("kit/TMP1075/run/circuit.json", circuit);
    for (const patch of [{ mutate: "flip-strap" }, { partial: true }, { address: "0x49" }, { datasheet_url: `${url}?other` }] as const) {
      writeRun(patch);
      await expectNotProven();
    }
  });

  it("projects the exact stored draft, keeps advisory and tenant data separate, and binds receipts to file bytes", async () => {
    writeBase(true);
    writeRun();
    writeJson("kit/TMP1075/run/circuit.json", circuit);
    writeJson("docs/driver-results/run1/TMP1075/evidence.json", {
      ...base.driver_evidence, generator: { ...generator, model: "unselected-library-model" },
    });
    writeJson("out/busmc/rerate-billion.json", {
      slurm_job_id: "12345", scenarios: [{ id: "order_fixture" }],
      candidates: [{ nominal_ohm: 3900, board_draws: 32, counts: { fast_rise_and_load: 32 },
        corners: { min_rise: { rise_ns: 20 }, max_rise: { rise_ns: 299 } } }],
    });
    const db = seedKeptDebit();
    const research = getResearch(" tmp1075 ")!;
    expect(research).toMatchObject({
      mpn, mcu: "esp32", verdict: "proven", meaning: "firmware and wiring agree with the datasheet in simulation",
      datasheet: { url, revision: expect.stringContaining("SBOS854F") },
      provenance: { evidence: "stored kit run", driver_generator: { provider: generator.provider, model: generator.model } },
      files: { paths: [...base.files.map(({ path }) => `driver/${path}`), "circuit/circuit.ato"], released: false,
        download: "/api/v1/parts/TMP1075/download", atopile_package: "/api/v1/parts/TMP1075/atopile-package" },
    });
    expect(research.provenance.driver_generator).toEqual({ provider: generator.provider, model: generator.model });
    expect(research.simulation).toContain("Nothing ran on a real board");
    expect(research.address_table).toHaveLength(32);
    expect(research.address_table.map(({ hex, citation, ...row }) => {
      expect(citation).toEqual({ url, page: 14, section: expect.stringContaining("Table 7-2") });
      expect(hex).toBe(`0x${row.address.toString(16).toUpperCase()}`);
      return row;
    })).toEqual(base.circuit_facts.address_table);
    expect(research.selected_address).toEqual(research.address_table.find(({ address }) => address === 0x48));
    expect(research.selected_address).toMatchObject({ hex: "0x48", straps: { A2: "GND", A1: "GND", A0: "GND" } });
    expect(research.facts.filter(({ key }) => /^address:\d+$/.test(key))).toHaveLength(32);
    const source = (page: number) => expect.objectContaining({ url, page, section: expect.any(String) });
    expect(research.facts).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: expect.stringMatching(/^pin:/), source: source(4) }),
      expect.objectContaining({ key: "circuit:supply:V+", source: source(5) }),
      expect.objectContaining({ key: expect.stringMatching(/^meas:/), source: source(21) }),
      expect.objectContaining({ key: "circuit:decoupling:V+", value: "10 nF", source: source(25) }),
      expect.objectContaining({ key: "circuit:pullup_ohm", value: "5000", unit: "Ω", source: source(25) }),
    ]));
    expect(research.wiring).toEqual(expect.arrayContaining([
      { text: expect.stringContaining("0x48 (A2 = GND, A1 = GND, A0 = GND)"), source: source(14) },
      { text: expect.stringContaining("10 nF from V+ to GND"), source: source(25) },
      { text: expect.stringContaining("5 kΩ pull-up recommendation"), source: source(25) },
    ]));
    expect(research.bus_advisory).toMatchObject({ design: expect.stringContaining("not the ESP32 kit draft or your board"), recommended_pullup_ohm: 3900 });
    expect(JSON.stringify(research.wiring)).not.toMatch(/3\.9 kΩ|fixture/);
    expect(getResearch(mpn, "tenant-other")).toEqual(research);
    const entitled = getResearch(mpn, "tenant-paid")!;
    expect(entitled).toEqual({ ...research, files: { ...research.files, released: true, note: "Stored kit files are released to this customer." } });
    for (const projection of [research, entitled]) {
      expect(Object.keys(projection.files).sort()).toEqual(["atopile_package", "download", "note", "paths", "released"]);
      const json = JSON.stringify(projection);
      expect(json).not.toMatch(/run_history|private-kit-job|tenant-paid|tenant-other|private-ledger-row|tenant-only-history|private-key|unselected-library-model/);
      for (const file of base.files) expect(json).not.toContain(JSON.stringify(file.content));
    }
    expect(db.prepare("SELECT id FROM ledger").all()).toEqual([{ id: "private-ledger-row" }]);

    const claudePrompt = renderPrompt(research, "claude-code");
    const atopilePrompt = renderPrompt(research, "atopile");
    expect(research.next_prompt).toBe(claudePrompt);
    expect(claudePrompt).toContain("board and Arduino firmware");
    expect(atopilePrompt).toContain(`GET ${research.files.atopile_package}`);
    for (const prompt of [claudePrompt, atopilePrompt]) {
      for (const page of [5, 14, 21, 25]) expect(prompt).toContain(`${url}#page=${page}`);
      expect(prompt).toContain("For comparison only: 3.9 kΩ");
      expect(prompt.split("\n").every((line) => /\[[^\]]+\]$/.test(line))).toBe(true);
    }

    const dir = receipt.artifact_root;
    const packageFiles = (await getAtopilePackage(mpn))!.files;
    expect(Object.keys(packageFiles).sort()).toEqual([`${dir}/README.md`, `${dir}/ato.yaml`, `${dir}/tmp1075.ato`]);
    const ato = packageFiles[`${dir}/tmp1075.ato`];
    expect(ato).toContain("addressor.base = 0x40");
    expect(ato).toContain("i2c.address = 0x48");
    expect(ato).toContain("assert addressor.address + 8 is i2c.address");
    expect(ato).toContain("assert power.voltage within 1.7V to 5.5V");
    expect(ato).toContain("power.voltage = 3.3V");
    receipt.sha256 = Object.fromEntries(["ato.yaml", "tmp1075.ato"].map((path) => [path, sha256(packageFiles[`${dir}/${path}`])]));
    expect((await getAtopilePackage(mpn))!.files).toEqual({
      ...packageFiles, [`${dir}/check-receipt.json`]: `${JSON.stringify(receipt, null, 2)}\n`,
    });
    writeJson("kit/TMP1075/run/circuit.json", { ...circuit, mcu: { ...circuit.mcu, rail: { ...circuit.mcu.rail, voltage: 3.2 } } });
    const changed = (await getAtopilePackage(mpn))!.files;
    expect(changed[`${dir}/tmp1075.ato`]).toBe(ato.replace("power.voltage = 3.3V", "power.voltage = 3.2V"));
    expect(Object.keys(changed)).not.toContain(`${dir}/check-receipt.json`);

    // Without stored component values or a generator on the chosen build, don't fill them in
    // from the nominal TMP1075 draft, fallback I2C pull-ups, runtime settings or other builds.
    const noValues = { ...base.circuit_facts, pullup_ohm: null, decoupling: [] };
    writeJson("kit/TMP1075/base.json", { ...base, circuit_facts: noValues, driver_evidence: { ...base.driver_evidence, generator: undefined } });
    writeJson("kit/TMP1075/run/circuit.json", buildCircuit(base.spec, noValues));
    const noValuesProjection = getResearch(mpn)!;
    expect(noValuesProjection).toMatchObject({ verdict: "proven", provenance: { driver_generator: null } });
    expect(noValuesProjection.facts.map(({ key }) => key)).not.toContain("circuit:pullup_ohm");
    expect(noValuesProjection.facts.map(({ key }) => key)).not.toContain("circuit:decoupling:V+");
    const instructions = noValuesProjection.wiring.map(({ text }) => text).join("\n");
    expect(instructions).toContain("there is no matched datasheet value in this draft");
    expect(instructions).not.toMatch(/10 nF|[45](?:\.7)? kΩ|3\.9 kΩ/);
  });
});
