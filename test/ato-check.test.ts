import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkEmittedAto } from "../src/lib/kit/ato-check";
import { readStoredKit } from "../src/lib/kit/kit";

const ATO = readStoredKit("TMP1075", join(__dirname, "fixtures/orderkey/kit"))!.ato!;
const PASS = "│   ✓ Verify electrical design [0.01s]   │";
let root: string;
let scratchLog: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "ato-check-test-"));
  scratchLog = join(root, "scratch.txt");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

async function mockCli(build: string, version = "0.15.9", command = join(root, "ato")) {
  await mkdir(dirname(command), { recursive: true });
  await writeFile(command, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv[2] === '--version') {
  fs.writeFileSync(${JSON.stringify(scratchLog)}, process.cwd());
  console.error('warning printed on stderr');
  console.log(${JSON.stringify(version)});
} else {
  ${build}
}
`, { mode: 0o700 });
  vi.stubEnv("ATO_ACCEPTANCE_CMD", command);
  return command;
}

async function expectScratchRemoved() {
  const scratch = await readFile(scratchLog, "utf8");
  await expect(access(scratch)).rejects.toMatchObject({ code: "ENOENT" });
}

describe("checkEmittedAto", () => {
  it("skips a missing default without falling back to PATH or the legacy override", async () => {
    const command = await mockCli(`console.log(${JSON.stringify(PASS)});`);
    vi.stubEnv("ATO_ACCEPTANCE_CMD", undefined);
    vi.stubEnv("ATO_CMD", command);
    vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({
      ran: false, ok: null, version: null, log_tail: "", reason: expect.stringContaining("unavailable"),
    });
    await expect(access(scratchLog)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects relative overrides", async () => {
    vi.stubEnv("ATO_ACCEPTANCE_CMD", "./ato");
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({
      ran: false, ok: null, reason: expect.stringContaining("absolute"),
    });
  });

  it.each(["0.15.8", "0.15.9.dev0"])("skips a non-exact version (%s) before build", async (version) => {
    await mockCli(`fs.writeFileSync(${JSON.stringify(join(root, "built"))}, 'yes');`, version);
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({
      ran: false, ok: null, version, reason: expect.stringContaining("0.15.9"),
    });
    await expect(access(join(root, "built"))).rejects.toMatchObject({ code: "ENOENT" });
    await expectScratchRemoved();
  });

  it("proves the electrical stage with a fresh project, isolated env and exact args", async () => {
    const command = join(root, "out", "ato-venv", "bin", "ato");
    await mockCli(String.raw`
      const assert = require('node:assert/strict');
      assert.deepEqual(process.argv.slice(2), [
        'build', '--verbose', '-j2', '--target', 'post-instantiation-design-check',
        '--exclude-target', 'default', './kit.ato:Example',
      ]);
      assert.equal(fs.readFileSync('kit.ato', 'utf8'), ${JSON.stringify(ATO)});
      assert.match(fs.readFileSync('ato.yaml', 'utf8'), /^requires-atopile: "0\.15\.9"$/m);
      assert.doesNotMatch(fs.readFileSync('ato.yaml', 'utf8'), /dependencies/);
      assert.equal(fs.readFileSync(${JSON.stringify(scratchLog)}, 'utf8'), process.cwd());
      assert.equal(process.env.CREEM_API_KEY, undefined);
      assert.equal(process.env.UNKNOWN_APP_SECRET, undefined);
      assert.equal(process.env.PATH, ${JSON.stringify(process.env.PATH)});
      assert.equal(process.env.HOME, process.cwd());
      assert.equal(process.env.CI, '1');
      assert.equal(require('node:fs').fstatSync(0).isCharacterDevice(), true);
      console.error(process.cwd() + '/kit.ato', process.argv[1], '/some/local/path.py');
      console.log('\u001b[32m' + ${JSON.stringify(PASS)} + '\u001b[0m');
    `, "0.15.9", command);
    vi.stubEnv("ATO_ACCEPTANCE_CMD", undefined);
    vi.stubEnv("CREEM_API_KEY", "stay-in-the-app");
    vi.stubEnv("UNKNOWN_APP_SECRET", "stay-in-the-app-too");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    const checked = await checkEmittedAto(ATO);
    expect(checked).toMatchObject({ ran: true, ok: true, version: "0.15.9", seconds: expect.any(Number) });
    expect(checked.log_tail).toContain(PASS);
    expect(checked.log_tail).not.toMatch(/firstack-ato-|ato-check-test-|\/some\/local|\u001b/);
    const first = await readFile(scratchLog, "utf8");
    await expectScratchRemoved();
    expect((await checkEmittedAto(ATO)).ok).toBe(true);
    expect(await readFile(scratchLog, "utf8")).not.toBe(first);
    await expectScratchRemoved();
  });

  it("fails a nonzero build even with a passing electrical stage", async () => {
    await mockCli(`console.log(${JSON.stringify(PASS)}); console.error('parse error'); process.exitCode = 1;`);
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({
      ran: true, ok: false, version: "0.15.9", log_tail: expect.stringContaining("parse error"),
    });
    await expectScratchRemoved();
  });

  it("does not infer an electrical pass from a zero exit code", async () => {
    await mockCli("console.log('Build successful!');");
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({
      ran: true, ok: false, reason: expect.stringContaining("did not report"),
    });
  });

  it("stops noisy builds and bounds the public log", async () => {
    await mockCli("for (;;) fs.writeSync(1, 'x'.repeat(8192));");
    const checked = await checkEmittedAto(ATO);
    expect(checked).toMatchObject({ ran: true, ok: false, reason: expect.stringContaining("output limit") });
    expect(checked.log_tail.length).toBeGreaterThan(0);
    expect(checked.log_tail.length).toBeLessThanOrEqual(2000);
    await expectScratchRemoved();
  });

  it("times out a silent build", async () => {
    await mockCli("setInterval(() => {}, 1000);");
    const setTimer = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(
      (fn, delay, ...args) => setTimer(fn, delay === 20_000 ? 100 : delay, ...args),
    );
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({
      ran: true, ok: false, reason: expect.stringContaining("timed out"),
    });
    await expectScratchRemoved();
  });

  it.skipIf(process.platform === "win32")("cleans up workers holding inherited pipes after the CLI exits", async () => {
    await mockCli(`
      require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'inherit',
      }).unref();
      console.log(${JSON.stringify(PASS)});
    `);
    await expect(checkEmittedAto(ATO)).resolves.toMatchObject({ ran: true, ok: true });
    await expectScratchRemoved();
  });
});
