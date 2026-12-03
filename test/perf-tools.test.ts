import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEsp32, ESP32_INI } from "../src/lib/driver/pio-cache";
import { pageTexts, storePdf } from "../src/lib/reader/pages";
import { parallelStages, StageTimeout, stageSignal } from "../src/lib/run-stage";
import { runTool } from "../src/lib/run-tool";

// Observe dispatch/publication without replacing either the processes or the filesystem.
vi.mock("node:child_process", async (load) => {
  const real = await load<typeof import("node:child_process")>();
  return { ...real, spawn: vi.fn(real.spawn) };
});
vi.mock("node:fs", async (load) => {
  const real = await load<typeof import("node:fs")>();
  return { ...real, renameSync: vi.fn(real.renameSync) };
});

const testEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", PATH: process.env.PATH };
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "firstack-perf-"));
  vi.clearAllMocks();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { force: true, recursive: true });
});

function executable(name: string, script: string) {
  const path = join(root, name);
  writeFileSync(path, `#!${process.execPath}\n${script}\n`, { mode: 0o700 });
  return path;
}

const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;
function waitFor(check: () => boolean, description: string) {
  return new Promise<void>((ready, reject) => {
    const watcher = watch(root, checkNow);
    const timer = realSetTimeout(() => { watcher.close(); reject(new Error(`Timed out waiting for ${description}`)); }, 8_000);
    function checkNow() {
      if (!check()) return;
      realClearTimeout(timer);
      watcher.close();
      ready();
    }
    checkNow();
  });
}

function running(pid: number) {
  try {
    // In a container an orphan can remain a zombie after SIGKILL; it is no longer executing.
    return !/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

it.skipIf(process.platform !== "linux")("times out with StageTimeout and stops both tool and grandchild", async () => {
  const ready = join(root, "pids");
  const grandchild = `
    require("node:fs").writeFileSync(process.argv[1], process.ppid + " " + process.pid);
    setTimeout(() => {}, 8000);
  `;
  const tool = `
    require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}, process.argv[1]], { stdio: "inherit" });
    setTimeout(() => {}, 8000);
  `;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const result = runTool("blocked compiler", process.execPath, ["-e", tool, ready], { timeoutMs: 1_000, env: { NODE_ENV: "test" } });
  const outcome = result.catch((error: unknown) => error);
  let pids: number[] = [];
  try {
    await waitFor(() => existsSync(ready) && /^\d+ \d+$/.test(readFileSync(ready, "utf8")), "tool PIDs");
    pids = readFileSync(ready, "utf8").split(" ").map(Number);
    expect(pids.map(running)).toEqual([true, true]);
    const childClosed = once(vi.mocked(spawn).mock.results[0].value, "close");
    await vi.advanceTimersByTimeAsync(1_000);
    const error = await outcome;
    expect(error).toBeInstanceOf(StageTimeout);
    expect(error).toMatchObject({ stage: "blocked compiler" });
    await childClosed;
    expect(pids.map(running)).toEqual([false, false]);
  } finally {
    await vi.advanceTimersByTimeAsync(1_000);
    for (const pid of pids.filter(running)) {
      try { process.kill(pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
  }
});

it("cancels a running parallel stage with the original sibling error", async () => {
  const failure = new Error("compile failed");
  let ready!: () => void;
  const started = new Promise<void>((resolve) => { ready = resolve; });
  const cancelled = vi.fn();
  const result = parallelStages(
    async () => { await started; throw failure; },
    () => new Promise<never>((_, reject) => {
      const signal = stageSignal()!;
      signal.addEventListener("abort", () => {
        cancelled(signal.reason);
        reject(signal.reason);
      }, { once: true });
      ready();
    }),
  );
  await expect(result).rejects.toBe(failure);
  expect(cancelled).toHaveBeenCalledExactlyOnceWith(failure);
});

const waitForFile = `
  function waitForFile(path) {
    return new Promise((ready, reject) => {
      const watcher = fs.watch(require("node:path").dirname(path), check);
      const timer = setTimeout(() => { watcher.close(); reject(new Error("gate never opened: " + path)); }, 5000);
      function check() {
        if (!fs.existsSync(path)) return;
        clearTimeout(timer);
        watcher.close();
        ready();
      }
      check();
    });
  }
`;

it("dispatches at most two tools globally and drains the queue", async () => {
  const gate = join(root, "release");
  const tool = `
    const fs = require("node:fs");
    ${waitForFile}
    const [ready, gate] = process.argv.slice(1);
    fs.writeFileSync(ready, "started");
    waitForFile(gate).then(() => console.log(ready));
  `;
  const markers = ["first", "second", "third", "fourth"].map((id) => join(root, id));
  const tools = markers.map((ready) => runTool(ready, process.execPath, ["-e", tool, ready, gate], { timeoutMs: 6_000, env: { NODE_ENV: "test" } }));
  const settled = Promise.allSettled(tools);
  try {
    await waitFor(() => markers.filter(existsSync).length >= 2, "two tools to start");
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(markers.filter(existsSync)).toHaveLength(2);
  } finally {
    writeFileSync(gate, "");
    await settled;
  }
  const results = await Promise.all(tools);
  expect(results.map(({ code }) => code)).toEqual([0, 0, 0, 0]);
  expect(results.map(({ output }) => output.trim())).toEqual(markers);
});

const hasFlock = process.platform === "linux" && spawnSync("flock", ["--version"], { env: testEnv }).status === 0;

describe.skipIf(!hasFlock)("PlatformIO cache (with flock)", () => {
  const input = (content = "// original") => [{ path: "platformio.ini", content: ESP32_INI }, { path: "src/main.cpp", content }];
  const build = (content?: string) => buildEsp32(join(root, "scratch"), input(content));
  const entries = () => readFileSync(join(root, "pio.log"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { project: string; buildDir: string; source: string });

  beforeEach(() => {
    const pio = executable("fake-pio", `
      const fs = require("node:fs");
      const { join } = require("node:path");
      ${waitForFile}
      (async () => {
        const [action, flag, project, ...args] = process.argv.slice(2);
        if (action !== "run" || flag !== "-d" || args.join(" ") !== "-e esp32dev -j1") throw new Error("unexpected PIO arguments");
        const active = join(project, "fake-active");
        fs.writeFileSync(active, "", { flag: "wx" });
        try {
          const source = fs.readFileSync(join(project, "src/main.cpp"), "utf8");
          fs.appendFileSync(${JSON.stringify(join(root, "pio.log"))}, JSON.stringify({ project, buildDir: process.env.PLATFORMIO_BUILD_DIR, source }) + "\\n");
          await waitForFile(${JSON.stringify(join(root, "release"))});
          if (fs.existsSync(${JSON.stringify(join(root, "fail"))})) {
            console.error("synthetic compiler error");
            process.exitCode = 7;
          }
        } finally { fs.unlinkSync(active); }
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `);
    vi.stubEnv("PIO_CMD", pio);
    vi.stubEnv("FIRSTACK_PIO_CACHE", join(root, "projects"));
    vi.stubEnv("PLATFORMIO_CORE_DIR", join(root, "pio-core"));
  });

  it("reuses project and build directories but invokes the tool even on a hit", async () => {
    writeFileSync(join(root, "release"), "");
    expect(await build()).toMatchObject({ code: 0, missing: false });
    writeFileSync(join(root, "fail"), "");
    expect(await build()).toMatchObject({ code: 7, missing: false, output: expect.stringContaining("synthetic compiler error") });
    rmSync(join(root, "fail"));
    expect(await build("// revised")).toMatchObject({ code: 0, missing: false });

    const calls = entries();
    expect(calls).toHaveLength(3);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[0].buildDir).toBe(join(calls[0].project, ".pio", "build"));
    expect(calls[2].project).not.toBe(calls[0].project);
    expect(calls[2].buildDir).not.toBe(calls[0].buildDir);
    expect(calls.map(({ source }) => source)).toEqual(["// original", "// original", "// revised"]);
  });

  it("rebuilds the requested source in isolation if the cached source was altered", async () => {
    writeFileSync(join(root, "release"), "");
    expect(await build()).toMatchObject({ code: 0 });
    const [cached] = entries();
    writeFileSync(join(cached.project, "src/main.cpp"), "// not the requested driver");
    expect(await build()).toMatchObject({ code: 0 });
    const [, isolated] = entries();
    expect(isolated.project).not.toBe(cached.project);
    expect(isolated.source).toBe("// original");
  });

  it("holds the project lock while two same-input builds are dispatched", async () => {
    const first = build();
    const second = build();
    const settled = Promise.allSettled([first, second]);
    try {
      const log = join(root, "pio.log");
      await waitFor(() => existsSync(log) && readFileSync(log, "utf8").endsWith("\n"), "the first compile");
      expect(spawn).toHaveBeenCalledTimes(2);
      const [call] = entries();
      const lock = join(call.project, "build.lock");
      for (const args of vi.mocked(spawn).mock.calls) {
        expect(args.slice(0, 2)).toEqual(["flock", expect.arrayContaining([lock])]);
      }
      // Probe the actual OS lock rather than sleeping and hoping the other process had time to overlap.
      expect(spawnSync("flock", ["--nonblock", "--conflict-exit-code", "42", lock, process.execPath, "-e", ""], {
        env: testEnv,
      }).status).toBe(42);
      expect(entries()).toHaveLength(1);
    } finally {
      writeFileSync(join(root, "release"), "");
      await settled;
    }
    expect((await Promise.all([first, second])).map(({ code }) => code)).toEqual([0, 0]);
    const calls = entries();
    expect(calls).toHaveLength(2);
    expect(calls[1]).toEqual(calls[0]);
  });
});

describe("PDF text cache", () => {
  const url = "https://example.invalid/sensor.pdf?rev=1";
  const bytes = (revision = "original") => Buffer.from(`%PDF-1.0\n${revision}\n%%EOF\n`);
  const texts = (revision = "original") => [`front: ${revision}`, "registers"];
  const extractions = () => readFileSync(join(root, "extract.log"), "utf8").trim().split("\n");

  beforeEach(() => {
    executable("pdfinfo", 'console.log("Pages: 2");');
    executable("pdftotext", `
      const fs = require("node:fs");
      const [layout, path, output] = process.argv.slice(2);
      if (layout !== "-layout" || output !== "-") throw new Error("unexpected pdftotext arguments");
      const revision = fs.readFileSync(path, "utf8").split("\\n")[1];
      fs.appendFileSync(${JSON.stringify(join(root, "extract.log"))}, revision + "\\n");
      process.stdout.write("front: " + revision + "\\fregisters\\f");
    `);
    vi.stubEnv("PATH", root);
  });

  it("hits only for the exact URL and PDF bytes", async () => {
    const read = async (target: string, pdfBytes: Buffer) => pageTexts(await storePdf(target, pdfBytes, root));
    expect(await read(url, bytes())).toEqual(texts());
    expect(await read(url, bytes())).toEqual(texts());
    expect(extractions()).toEqual(["original"]);
    expect(await read(`${url}&format=pdf`, bytes())).toEqual(texts());
    expect(extractions()).toEqual(["original", "original"]);
    expect(await read(url, bytes("revised"))).toEqual(texts("revised"));
    expect(extractions()).toEqual(["original", "original", "revised"]);
  });

  it("regenerates corrupt text and atomically publishes concurrent writes", async () => {
    const pdf = await storePdf(url, bytes(), root);
    expect(await pageTexts(pdf)).toEqual(texts());
    const [initial] = vi.mocked(renameSync).mock.calls.filter(([, path]) => String(path).endsWith(".json"));
    const cache = String(initial[1]);
    writeFileSync(cache, '["truncated');
    vi.mocked(renameSync).mockClear();

    const fs = await vi.importActual<typeof import("node:fs")>("node:fs");
    const stagedTexts: unknown[] = [];
    await vi.mocked(renameSync).withImplementation((part, target) => {
      stagedTexts.push(JSON.parse(readFileSync(part, "utf8")));
      fs.renameSync(part, target);
    }, async () => {
      // All three calls see the corrupt cache before any child can return a replacement.
      const results = await Promise.allSettled([pageTexts(pdf), pageTexts(pdf), pageTexts(pdf)]);
      expect(results).toEqual(Array.from({ length: 3 }, () => ({ status: "fulfilled", value: texts() })));
    });
    expect(stagedTexts).toEqual([texts(), texts(), texts()]);
    expect(extractions()).toEqual(Array(4).fill("original"));
    const publications = vi.mocked(renameSync).mock.calls;
    expect(publications).toHaveLength(3);
    expect(new Set(publications.map(([part]) => part)).size).toBe(3);
    for (const [part, target] of publications) {
      expect(String(part)).toMatch(/\.part$/);
      expect(target).toBe(cache);
    }
    expect(readdirSync(pdf.dir).sort()).toEqual(["datasheet.pdf", basename(cache)].sort());
    expect(JSON.parse(readFileSync(cache, "utf8"))).toEqual(texts());
    expect(await pageTexts(pdf)).toEqual(texts());
    expect(extractions()).toHaveLength(4);
  });
});
