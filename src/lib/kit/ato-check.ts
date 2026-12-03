import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { stripVTControlCharacters } from "node:util";

export interface AtoCheck {
  ran: boolean;
  ok: boolean | null;
  version: string | null;
  seconds: number;
  log_tail: string;
  reason?: string;
}

const VERSION = "0.15.9";
const VERSION_MS = 10_000;
const BUILD_MS = 20_000;
const MAX_OUTPUT = 1024 * 1024;
const CAPTURE_BYTES = 16 * 1024;
const PUBLIC_TAIL = 2000;
const BUILD_ARGS = [
  "build", "--verbose", "-j2", "--target", "post-instantiation-design-check",
  "--exclude-target", "default", "./kit.ato:Example",
];

function run(command: string, args: string[], cwd: string, timeout: number, stdoutOnly = false) {
  return new Promise<{ code: number | null; output: string; error?: string }>((done) => {
    // Use a fresh process group on POSIX: the Python CLI can launch worker processes.
    const group = process.platform !== "win32";
    const child = spawn(command, args, {
      cwd,
      detached: group,
      stdio: ["ignore", "pipe", "pipe"],
      // Allow executable/interpreter lookup, but not app credentials or the user's tool config.
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        HOME: cwd,
        XDG_CONFIG_HOME: join(cwd, ".config"),
        XDG_CACHE_HOME: join(cwd, ".cache"),
        XDG_DATA_HOME: join(cwd, ".local", "share"),
        XDG_STATE_HOME: join(cwd, ".local", "state"),
        TMPDIR: cwd,
        LANG: "C.UTF-8",
        CI: "1",
        TERM: "dumb",
        NO_COLOR: "1",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    let output: Buffer = Buffer.alloc(0);
    let bytes = 0;
    let finished = false;

    function kill() {
      try {
        if (group && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        // The group can already be gone.
      }
    }

    function finish(code: number | null, error?: string) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      done({ code, output: stripVTControlCharacters(output.toString("utf8")), error });
    }

    function capture(chunk: Buffer, keep: boolean) {
      if (finished) return;
      bytes += chunk.length;
      const truncatedVersion = stdoutOnly && keep && output.length + chunk.length > CAPTURE_BYTES;
      if (keep) {
        output = chunk.length >= CAPTURE_BYTES
          ? chunk.subarray(-CAPTURE_BYTES)
          : Buffer.concat([output.subarray(Math.max(0, output.length + chunk.length - CAPTURE_BYTES)), chunk]);
      }
      if (bytes > MAX_OUTPUT || truncatedVersion) {
        kill();
        finish(null, "compiler output limit exceeded");
      }
    }

    const timer = setTimeout(() => {
      kill();
      finish(null, "compiler timed out");
    }, timeout);
    child.stdout.on("data", (chunk: Buffer) => capture(chunk, true));
    child.stderr.on("data", (chunk: Buffer) => capture(chunk, !stdoutOnly));
    child.once("error", () => finish(null, "compiler could not start"));
    // Clean up any stray workers even on success, without waiting on their inherited pipes.
    child.once("exit", () => { if (!finished && group) kill(); });
    child.once("close", (code) => finish(code));
  });
}

function publicTail(output: string, localPaths: string[]): string {
  for (const path of localPaths.sort((a, b) => b.length - a.length)) {
    if (path.length > 1) output = output.replaceAll(path, "<local>");
  }
  return output
    .replace(/(?<![\w./])\/(?:[^\s/<>"'│]+\/)*[^\s/<>"'│]+/g, "<local>")
    // Drop remaining terminal/control characters, preserving line breaks and tabs.
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")
    .trim()
    .slice(-PUBLIC_TAIL);
}

/** Advisory compiler check for our emitted kit + Example stub only. Never pass customer source here. */
export async function checkEmittedAto(ato: string): Promise<AtoCheck> {
  const started = performance.now();
  let dir: string | undefined;
  let version: string | null = null;
  let ran = false;
  const result = (ok: boolean | null, log_tail = "", reason?: string): AtoCheck => ({
    ran, ok, version, seconds: (performance.now() - started) / 1000, log_tail,
    ...(reason ? { reason } : {}),
  });

  try {
    const command = process.env.ATO_ACCEPTANCE_CMD ?? resolve("out/ato-venv/bin/ato");
    if (!isAbsolute(command)) return result(null, "", "ATO_ACCEPTANCE_CMD must be an absolute executable path");
    try {
      if (!(await stat(command)).isFile()) return result(null, "", "pinned atopile executable unavailable");
      await access(command, constants.X_OK);
    } catch {
      return result(null, "", "pinned atopile executable unavailable");
    }

    dir = await mkdtemp(join(tmpdir(), "firstack-ato-"));
    const probe = await run(command, ["--version"], dir, VERSION_MS, true);
    if (probe.error || probe.code !== 0) return result(null, "", probe.error ?? "atopile version probe failed");
    const reported = probe.output.trim();
    version = /^\d{1,8}(?:\.\d{1,8}){1,3}(?:[a-z0-9.+-]{1,32})?$/i.test(reported) ? reported : null;
    if (version !== VERSION) return result(null, "", `requires atopile ${VERSION}`);

    await writeFile(join(dir, "ato.yaml"), `requires-atopile: "${VERSION}"\npaths:\n  src: ./\n  layout: ./layouts\nbuilds:\n  default:\n    entry: kit.ato:Example\n`);
    await writeFile(join(dir, "kit.ato"), ato);
    const build = await run(command, BUILD_ARGS, dir, BUILD_MS);
    ran = build.error !== "compiler could not start";
    const tail = publicTail(build.output, [dir, command, process.cwd(), homedir()]);
    if (!ran) return result(null, tail, build.error);
    if (build.error) return result(false, tail, build.error);
    if (build.code !== 0) return result(false, tail, "atopile build failed");
    if (!/^\s*│?\s*✓ Verify electrical design \[/m.test(build.output)) {
      return result(false, tail, "atopile did not report a passed electrical design check");
    }
    return result(true, tail);
  } catch {
    return result(ran ? false : null, "", "could not complete the atopile electrical check");
  } finally {
    if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
