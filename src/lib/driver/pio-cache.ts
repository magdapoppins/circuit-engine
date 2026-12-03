import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { runTool } from "../run-tool";

export const ESP32_INI = "[env:esp32dev]\nplatform = espressif32\nboard = esp32dev\nframework = arduino\n";

type Input = { path: string; content: string };

function writeProject(dir: string, inputs: Input[]) {
  for (const { path, content } of inputs) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
}

/** Retain incremental builds, not a bypass around `pio run`: every result comes from the actual command. */
export async function buildEsp32(scratch: string, inputs: Input[]) {
  const command = process.env.PIO_CMD || "pio";
  const root = resolve(process.env.FIRSTACK_PIO_CACHE || join(process.env.KIT_OUT_ROOT || "out", ".cache", "platformio"));
  const key = createHash("sha256").update(JSON.stringify(["esp32-project-v1", command, process.env.PLATFORMIO_CORE_DIR, inputs])).digest("hex");
  const project = join(root, key);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!existsSync(project)) {
    const tmp = mkdtempSync(join(root, ".project-"));
    try {
      writeProject(tmp, inputs);
      try { renameSync(tmp, project); }
      catch (error) { if (!existsSync(project)) throw error; } // another process published identical source
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  const args = (dir: string) => ["run", "-d", dir, "-e", "esp32dev", "-j1"];
  const env = (dir: string) => ({
    ...process.env,
    PLATFORMIO_BUILD_DIR: join(dir, ".pio", "build"),
    PLATFORMIO_BUILD_CACHE_DIR: join(root, "objects"),
  });
  let inputsMatch = false;
  try { inputsMatch = inputs.every(({ path, content }) => readFileSync(join(project, path), "utf8") === content); }
  catch { /* missing inputs must never validate an earlier build */ }
  if (inputsMatch) {
    // SCons must not mutate one project from two runs at once. The OS releases the lock even after a timeout.
    const cached = await runTool("compile ESP32", "flock", ["--no-fork", join(project, "build.lock"), command, ...args(project)], { timeoutMs: 180_000, env: env(project) });
    if (!cached.missing) return cached;
  }
  // No flock or damaged cache: isolate this project's outputs; retain the shared toolchain and object cache.
  mkdirSync(scratch, { recursive: true });
  const isolated = mkdtempSync(join(scratch, "build-"));
  try {
    writeProject(isolated, inputs);
    return await runTool("compile ESP32 (isolated)", command, args(isolated), { timeoutMs: 180_000, env: env(isolated) });
  } finally { rmSync(isolated, { recursive: true, force: true }); }
}
