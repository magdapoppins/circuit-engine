import { execFile } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { llmBackend } from "../src/lib/driver/generate";

const exec = promisify(execFile);
const setup = "run scripts/setup-toolchain.sh as the service user";
const numericVersion = /\b(\d{1,5}\.\d{1,5}(?:\.\d{1,6})?)\b/;
type Status = "ok" | "missing" | "wrong version";
interface Check {
  status: Status;
  required: boolean;
  fix: string;
  version?: string;
}

const check = (ok: boolean, fix: string, required = true): Check => ({ status: ok ? "ok" : "missing", required, fix });

function versionCheck(version: string | undefined, accepts: (major: number, minor: number) => boolean, fix: string, required: boolean): Check {
  if (!version) return check(false, fix, required);
  const [major, minor] = version.split(".").map(Number);
  return { status: accepts(major, minor) ? "ok" : "wrong version", required, fix, version };
}

async function executable(bin: string): Promise<boolean> {
  const paths = bin.includes("/") ? [bin] : (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, bin));
  for (const path of paths) {
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return true;
    } catch { /* try the next PATH entry */ }
  }
  return false;
}

async function tool(bin: string, banner: RegExp, accepts: (major: number, minor: number) => boolean, fix: string, required = true): Promise<Check> {
  if (!(await executable(bin))) return check(false, fix, required);
  try {
    const { stdout, stderr } = await exec(bin, ["--version"], { timeout: 3_000, maxBuffer: 64 * 1024 });
    const versionLine = `${stdout}\n${stderr}`.split("\n").find((line) => banner.test(line));
    const version = versionLine?.match(numericVersion)?.[1];
    if (version) return versionCheck(version, accepts, fix, required);
  } catch { /* do not expose executable paths, arguments or output */ }
  return { status: "wrong version", required, fix };
}

async function manifest(path: string, fix: string): Promise<Check> {
  try {
    const pkg: { version?: unknown } = JSON.parse(await readFile(path, "utf8"));
    if (typeof pkg.version === "string") {
      const version = pkg.version.match(/^\d{1,5}\.\d{1,5}(?:\.\d{1,6})?(?!\d)/)?.[0];
      if (version) return { ...check(true, fix), version };
    }
  } catch { /* the package is not ready */ }
  return check(false, fix);
}

async function writablePath(path: string, kind: "dir" | "file"): Promise<boolean> {
  let current = resolve(path);
  for (;;) {
    try {
      const info = await stat(current);
      if (kind === "dir" ? !info.isDirectory() : !info.isFile()) return false;
      await access(current, constants.W_OK | (kind === "dir" ? constants.X_OK : constants.R_OK));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
    kind = "dir";
  }
}

export async function collectToolChecks(): Promise<Record<string, Check>> {
  const env = process.env;
  const backend = llmBackend(env);
  const command = env.DRIVER_LLM_CMD?.trim() ?? "";
  // Check a plain wrapper path without executing it. Complex shell strings are opaque to a local doctor.
  const wrapper = /^[\w./-]+$/.test(command) ? command : null;
  const pioDir = resolve(/*turbopackIgnore: true*/ env.PLATFORMIO_CORE_DIR || join(homedir(), ".platformio"));
  const db = env.DATABASE_PATH || "data/app.db";
  const anyVersion = () => true;
  const present = (key: string) => Boolean(env[key]?.trim());
  const entries = {
    node: versionCheck(process.versions.node.match(numericVersion)?.[1], (major) => major >= 22, "install Node.js 22 or newer", true),
    python3: tool("python3", /^Python /, (major, minor) => major === 3 && minor >= 8, `${setup} (Python 3.8+)`),
    hostCxx: tool(env.HOST_CXX || "g++", /^(?!.*(?:copyright|warranty))/i, (major) => major >= 7, `${setup}, or set HOST_CXX to GCC 7+`),
    platformio: tool(env.PIO_CMD || "pio", /PlatformIO/i, (major) => major >= 6, `${setup} and add ~/.local/share/firstack/bin to PATH`),
    espressif32: manifest(join(pioDir, "platforms/espressif32/platform.json"), `${setup} with the same PLATFORMIO_CORE_DIR`),
    arduinoEsp32: manifest(join(pioDir, "packages/framework-arduinoespressif32/package.json"), `${setup} with the same PLATFORMIO_CORE_DIR`),
    ato: tool(env.ATO_CMD || "ato", /ato|^\s*\d+\./i, (major, minor) => major === 0 && minor === 15, `${setup} --ato and add ~/.local/bin to PATH; otherwise circuit compilation is skipped`, false),
    atoPython: tool(env.ATO_PYTHON || join(homedir(), ".local/share/uv/tools/atopile/bin/python"), /^Python /, (major, minor) => major === 3 && minor >= 14, `${setup} --ato or set ATO_PYTHON to the atopile venv Python; otherwise the solver may be skipped`, false),
    qemu: tool("qemu-system-xtensa", /QEMU emulator version/i, anyVersion, `${setup} --qemu for standalone ESP32 emulation (not needed by the kit)`, false),
    keenableApiKey: check(present("KEENABLE_API_KEY"), "set KEENABLE_API_KEY for datasheet discovery and extraction"),
    creemApiKey: check(present("CREEM_API_KEY"), "set CREEM_API_KEY for the paid HTTP kit route"),
    creemWebhookSecret: check(present("CREEM_WEBHOOK_SECRET"), "set CREEM_WEBHOOK_SECRET if using test checkout webhooks", false),
    llm: (async () => {
      if (backend === "api") return check(present("ANTHROPIC_API_KEY"), "set ANTHROPIC_API_KEY for DRIVER_LLM=api");
      if (backend === "verda") return check(present("VERDA_INFERENCE_API_KEY"), "set VERDA_INFERENCE_API_KEY for DRIVER_LLM=verda");
      const bin = backend === "default" ? "claude" : wrapper;
      return check(await executable("sh") && (!bin || await executable(bin)), "set DRIVER_LLM=api and ANTHROPIC_API_KEY, or configure a working DRIVER_LLM_CMD");
    })(),
    kitOutput: writablePath(env.KIT_OUT_ROOT || "out", "dir").then((ok) => check(ok, "set KIT_OUT_ROOT to a writable persistent directory")),
    sqlite: (async () => check(db === ":memory:" || (await writablePath(db, "file") && await writablePath(dirname(db), "dir")), "set DATABASE_PATH to a writable SQLite file in a writable directory"))(),
  };
  return Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([name, result]) => [name, await result])));
}

/** A public allowlist: no paths, commands, diagnostics, or environment values. */
export async function publicToolStatus() {
  const checks = await collectToolChecks();
  return {
    ready: Object.values(checks).every((item) => !item.required || item.status === "ok"),
    ...Object.fromEntries(Object.entries(checks).map(([name, item]) => [name, {
      ok: item.status === "ok",
      required: item.required,
      ...(item.version ? { version: item.version } : {}),
    }])),
  };
}

async function main() {
  for (const [name, item] of Object.entries(await collectToolChecks())) {
    const version = item.version ? ` (${item.version})` : "";
    const fix = item.status === "ok" ? "" : `${item.required ? "" : " [optional]"} — ${item.fix}`;
    console.log(`${name}: ${item.status}${version}${fix}`);
    if (item.required && item.status !== "ok") process.exitCode = 1;
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  void main().catch(() => {
    console.error("doctor: could not complete local readiness checks");
    process.exitCode = 1;
  });
}
