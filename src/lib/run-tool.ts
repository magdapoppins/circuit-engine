import { spawn } from "node:child_process";
import { runStage, stageSignal } from "./run-stage";

interface ToolResult {
  code: number | null;
  output: string;
  seconds: number;
  missing: boolean;
}

// A PlatformIO invocation uses -j1 so it occupies one lane, like a native compiler.
const TOOL_SLOTS = 2;
let active = 0;
const waiters: (() => void)[] = [];
async function acquire(signal: AbortSignal): Promise<() => void> {
  signal.throwIfAborted();
  if (active < TOOL_SLOTS) active++;
  else await new Promise<void>((ready, reject) => {
    const take = () => { signal.removeEventListener("abort", cancel); ready(); };
    function cancel() {
      const index = waiters.indexOf(take);
      if (index >= 0) waiters.splice(index, 1);
      reject(signal.reason);
    }
    waiters.push(take);
    signal.addEventListener("abort", cancel, { once: true });
  });
  return () => { const next = waiters.shift(); if (next) next(); else active--; };
}

/** Kill the entire tool process group on timeout, including nested compiler processes. */
export function runTool(
  stage: string, command: string, args: string[],
  options: { cwd?: string; timeoutMs: number; env?: NodeJS.ProcessEnv; maxOutput?: number; stdin?: string; captureStderr?: boolean },
): Promise<ToolResult> {
  return runStage(stage, options.timeoutMs, async () => {
    const signal = stageSignal()!;
    const release = await acquire(signal);
    try {
      signal.throwIfAborted();
      return await new Promise<ToolResult>((resolve, reject) => {
        const started = performance.now();
        const group = process.platform !== "win32";
        const child = spawn(command, args, { cwd: options.cwd, env: options.env, detached: group, stdio: ["pipe", "pipe", "pipe"] });
        let output = "";
        let missing = false;
        let overflow = false;
        const terminate = () => {
          try { if (group && child.pid) process.kill(-child.pid, "SIGKILL"); else child.kill("SIGKILL"); }
          catch { /* the process group has already exited */ }
        };
        signal.addEventListener("abort", terminate, { once: true });
        const collect = (chunk: string) => {
          if (overflow) return;
          output += chunk;
          if (output.length > (options.maxOutput ?? 2 * 1024 * 1024)) {
            overflow = true;
            terminate();
          }
        };
        child.stdout.setEncoding("utf8").on("data", collect);
        child.stderr.setEncoding("utf8").on("data", options.captureStderr === false ? () => {} : collect);
        child.stdin.on("error", () => { /* a command may exit before reading the prompt */ });
        child.stdin.end(options.stdin);
        child.on("error", (error: NodeJS.ErrnoException) => {
          missing = error.code === "ENOENT";
          output += `\n${error.message}`;
        });
        child.on("close", (code) => {
          signal.removeEventListener("abort", terminate);
          if (signal.aborted) reject(signal.reason);
          else if (overflow) reject(new Error(`${stage} exceeded its output limit`));
          else resolve({ code, output, missing, seconds: (performance.now() - started) / 1000 });
        });
      });
    } finally { release(); }
  });
}
