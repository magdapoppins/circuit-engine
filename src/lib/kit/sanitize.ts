// Offline only: builds and executes a trusted local driver, not a sandbox for uploaded code.
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import type { LibraryFile } from "../driver/generate";
import { hostTestFiles, type HostTestPlan } from "../driver/model";
import type { Spec } from "../driver/spec";

type Finding = {
  status: "finding";
  sanitizer: "asan" | "ubsan";
  diagnostic: string;
} & ({ file: string; line: number } | { file: null; line: null });

export type SanitizeResult =
  | { status: "clean" }
  | Finding
  | { status: "error"; phase: "build" | "run"; reason: string; log: string };

function run(command: string, args: string[], cwd: string, timeout: number, env = process.env) {
  return new Promise<{ failure: string | null; stdout: string; stderr: string }>((resolve) => {
    execFile(command, args, { cwd, env, timeout, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      const failure = !error ? null
        : error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "output limit exceeded"
        : error.killed ? `timed out after ${timeout / 1000}s`
        : error.signal ? `killed by ${error.signal}`
        : typeof error.code === "number" ? `exited with code ${error.code}`
        : error.message;
      resolve({ failure, stdout, stderr });
    });
  });
}

function firstFinding(stderr: string, dir: string): Finding | null {
  const localPrefix = dir + sep;
  const location = (file: string, line: string) => ({
    file: file.startsWith(localPrefix) ? file.slice(localPrefix.length) : file,
    line: Number(line),
  });
  const lines = stderr.split(/\r?\n/);
  for (const [index, text] of lines.entries()) {
    const ub = /^(.+?):(\d+)(?::\d+)?: runtime error: (.+)$/.exec(text);
    if (ub) return { status: "finding", sanitizer: "ubsan", diagnostic: ub[3], ...location(ub[1], ub[2]) };
    const asan = /^(?:==\d+==\s*)?ERROR: (?:Address|Leak)Sanitizer: (.+)$/.exec(text);
    if (!asan) continue;
    let firstFrame: { file: string; line: number } | null = null;
    let inStack = false;
    for (const frame of lines.slice(index + 1)) {
      // Look only at the fault stack, not later stacks describing allocations or frees.
      if (!/^\s*#\d+\s/.test(frame)) {
        if (inStack) break;
        continue;
      }
      inStack = true;
      const source = /\s((?:\/.*?|[^\s]+\.(?:cpp|cc|c|h|hpp))):(\d+)(?::\d+)?(?=\s|$)/.exec(frame);
      if (!source) continue;
      const where = location(source[1], source[2]);
      if (source[1].startsWith(localPrefix)) {
        firstFrame = where;
        break;
      }
      firstFrame ??= where;
    }
    return { status: "finding", sanitizer: "asan", diagnostic: asan[1], ...(firstFrame ?? { file: null, line: null }) };
  }
  return null;
}

function completed(stdout: string, plan: HostTestPlan): boolean {
  const lines = stdout.split(/\r?\n/);
  let examples = 0;
  let checks = 0;
  for (const line of lines) {
    if (!line.startsWith("RESULT ")) continue;
    try {
      const result = JSON.parse(line.slice(7));
      if (result.kind === "example") examples++;
      else if (result.kind === "check") checks++;
    } catch {
      // The missing result will make completion fail below.
    }
  }
  return lines.includes("DONE") && examples === plan.examples.length && checks === plan.checks.length;
}

/** Runs the normal native gate with instrumentation. `spec` must already reflect the circuit's bus. */
export async function sanitizeDriver(spec: Spec, files: readonly LibraryFile[]): Promise<SanitizeResult> {
  let dir: string | undefined;
  let phase: "build" | "run" = "build";
  try {
    dir = mkdtempSync(join(tmpdir(), "firstack-sanitize-"));
    const plan = hostTestFiles(spec);
    for (const file of plan.files) writeFileSync(join(dir, file.path), file.content);
    for (const path of ["DeviceX.h", "DeviceX.cpp"]) {
      const file = files.find(file => file.path === path);
      if (!file) throw new Error(`Missing ${path}`);
      writeFileSync(join(dir, path), file.content);
    }
    const binary = join(dir, "host_test");
    const build = await run("nice", ["-n", "10", process.env.HOST_CXX || "clang++",
      "-std=c++17", "-O1", "-w", "-g", "-fno-omit-frame-pointer",
      "-fsanitize=address,undefined", "-fno-sanitize-recover=all",
      ...(process.platform === "linux" ? ["-no-pie"] : []),
      "-I", dir, join(dir, "DeviceX.cpp"), join(dir, "test_main.cpp"), "-o", binary,
    ], dir, 120_000);
    if (build.failure) return { status: "error", phase, reason: build.failure, log: build.stderr + build.stdout };

    phase = "run";
    const test = await run(binary, [], dir, 15_000, {
      ...process.env,
      ASAN_OPTIONS: "halt_on_error=1:symbolize=1:allow_addr2line=1",
      UBSAN_OPTIONS: "halt_on_error=1",
    });
    const finding = firstFinding(test.stderr, dir);
    if (finding) return finding;
    if (test.failure || !completed(test.stdout, plan)) {
      return { status: "error", phase, reason: test.failure ?? "normal host vectors did not complete", log: test.stderr + test.stdout };
    }
    return { status: "clean" };
  } catch (error) {
    return { status: "error", phase, reason: error instanceof Error ? error.message : String(error), log: "" };
  } finally {
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
}

/** Deliberate UBSan positive control: normal vectors call begin(), even on a silent bus. */
export function plantSignedShift(files: readonly LibraryFile[]): LibraryFile[] {
  const source = files.find((file) => file.path === "DeviceX.cpp");
  const begin = /\bDeviceX::begin\s*\([^{};]*\)\s*\{/;
  if (!source || !begin.test(source.content)) throw new Error("cannot plant signed shift: no DeviceX::begin definition in DeviceX.cpp");
  const content = source.content.replace(begin, "$&\n  volatile int firstack_shift_input = -1;\n  volatile int firstack_shift_result = firstack_shift_input << 1;\n  (void)firstack_shift_result;\n");
  return files.map((file) => file === source ? { ...file, content } : file);
}
