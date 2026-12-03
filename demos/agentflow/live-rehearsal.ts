import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTcpServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeCreem } from "../../test/fake-creem";
import { openDb } from "../../src/lib/db";
import { demoKey, loopbackBase, root, type FlowOptions } from "./live-flow";

export type Rehearsal = FlowOptions & { signal: AbortSignal; grantTestCredits: () => Promise<void> };

/** Start a private local Next server and fake CREEM. The callback receives the key in memory, never on stdout. */
export async function withAgentRehearsal<T>(
  options: { baseUrl?: string; apiKey?: string; pio?: boolean; signal?: AbortSignal },
  run: (rehearsal: Rehearsal) => Promise<T>,
): Promise<T> {
  const baseUrl = loopbackBase(options.baseUrl);
  const port = Number(new URL(baseUrl).port);
  const apiKey = demoKey(options.apiKey ?? process.env.KIT_DEMO_API_KEY ?? `pd_${randomBytes(24).toString("hex")}`);
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  const work = mkdtempSync(join(tmpdir(), "firstack-rehearsal-"));
  const fake = fakeCreem({ checkoutBase: "https://checkout.invalid/stand-in" });
  const creem = createServer(async (req, res) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const reply = await fake.fetchMock(`http://127.0.0.1${req.url}`, {
        method: req.method, body: chunks.length ? Buffer.concat(chunks).toString() : undefined,
      });
      res.writeHead(reply.status, { "content-type": "application/json" }).end(await reply.text());
    } catch { res.writeHead(500).end(); }
  });
  let dev: ChildProcess | undefined;
  let exited: Promise<unknown> | undefined;
  const killDev = (how: NodeJS.Signals) => {
    if (!dev?.pid) return;
    try { process.kill(-dev.pid, how); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  };
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const abortDev = () => killDev("SIGTERM");
  signal.addEventListener("abort", abortDev, { once: true });
  try {
    const probe = createTcpServer();
    await new Promise<void>((ok, fail) => probe.once("error", () => fail(new Error("Rehearsal port is already in use or unavailable."))).listen(port, "127.0.0.1", ok));
    await new Promise<void>((ok) => probe.close(() => ok()));
    const stored = process.env.AGENTLIVE_TMP1075_STORE;
    if (stored) {
      const target = join(work, "kit", "TMP1075");
      mkdirSync(join(target, "run"), { recursive: true });
      for (const file of ["base.json", "run/evidence.json", "run/circuit.json"]) cpSync(join(stored, file), join(target, file));
    } else cpSync(join(root, "test/fixtures/orderkey/kit"), join(work, "kit"), { recursive: true });
    await new Promise<void>((ok, fail) => creem.once("error", fail).listen(0, "127.0.0.1", ok));
    const providerEnv = {
      DATABASE_PATH: join(work, "app.db"),
      CREEM_API_BASE: `http://127.0.0.1:${(creem.address() as AddressInfo).port}/v1`,
      CREEM_API_KEY: "local-stand-in", CREEM_WEBHOOK_SECRET: "unused-local-stand-in", CREEM_SELF_CREDIT: "0",
    };
    const env = {
      NODE_ENV: "development" as const, PATH: process.env.PATH, HOME: process.env.HOME,
      ...(process.env.PLATFORMIO_CORE_DIR ? { PLATFORMIO_CORE_DIR: process.env.PLATFORMIO_CORE_DIR } : {}),
      ...providerEnv, APP_BASE_URL: baseUrl, KIT_OUT_ROOT: work, KIT_DEMO_API_KEY: apiKey, KIT_DEMO_MODE: "1", KIT_ADMIN_KEY: "",
      KEENABLE_API_KEY: "", KEENABLE_MONITOR_SECRET: "", ORDERKEY_SECRET: randomBytes(32).toString("hex"),
      CHECK_UNSANDBOXED: "0", CHECK_PIO: options.pio ? "1" : "0", HOST_CXX: "/usr/bin/g++", PIO_CMD: process.env.PIO_CMD || "pio",
      NEXT_TELEMETRY_DISABLED: "1", UV_THREADPOOL_SIZE: "2", RAYON_NUM_THREADS: "2", NEXT_PUBLIC_KIT_MOCK: "0",
      PLATFORMIO_SETTING_ENABLE_TELEMETRY: "no", PLATFORMIO_RUN_JOBS: "2",
    };
    signal.throwIfAborted();
    const child = dev = spawn("pnpm", ["dev", "-p", String(port), "--hostname", "127.0.0.1"], {
      cwd: root, env, detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    exited = new Promise((ok) => child.once("close", ok));
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("Local Next.js did not become ready.")), 30_000);
      let window = "";
      const data = (chunk: Buffer) => {
        window = (window + String(chunk)).slice(-1024);
        if (/Ready in/.test(window)) { clearTimeout(timer); ok(); }
      };
      // Do not surface raw server output: test credentials and request bodies stay private.
      child.stdout!.on("data", data);
      child.stderr!.on("data", data);
      child.once("error", () => { clearTimeout(timer); fail(new Error("Could not run pnpm dev.")); });
      child.once("close", (code) => { clearTimeout(timer); fail(new Error(`Local Next.js exited (${code}) before readiness.`)); });
    });
    const signUp = await fetch(`${baseUrl}/api/v1/customers`, {
      method: "POST", redirect: "error", headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "agentlive@example.invalid" }), signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (signUp.status !== 201) throw new Error(`Local test account creation failed (HTTP ${signUp.status}).`);
    const { customer_id: id } = await signUp.json();
    if (typeof id !== "string" || !/^cus_[a-f0-9]+$/.test(id)) throw new Error("Invalid local test account receipt.");
    const db = openDb(providerEnv.DATABASE_PATH);
    try {
      if (db.prepare("UPDATE customers SET api_key = ? WHERE id = ?").run(apiKey, id).changes !== 1) throw new Error("Could not bind isolated rehearsal account.");
    } finally { db.close(); }
    let grantAttempted = false;
    const grantTestCredits = async () => {
      if (grantAttempted) throw new Error("The test grant has already been attempted.");
      grantAttempted = true;
      // Run ledger.grant with its own DB/provider environment; do not mutate a capture runner's globals.
      await new Promise<void>((ok, fail) => {
        execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e",
          `import { grant } from './src/lib/ledger.ts'; await grant(${JSON.stringify(id)}, 200, 'agentlive-local-stand-in');`],
        { cwd: root, env: { NODE_ENV: "development", PATH: process.env.PATH, ...providerEnv }, signal, timeout: 15_000 },
        (error) => error ? fail(new Error("Local stand-in grant failed; reconcile before retrying.")) : ok());
      });
    };
    signal.throwIfAborted();
    console.log(`AGENTLIVE_READY ${baseUrl} (isolated DB; local CREEM stand-in)`);
    return await run({ baseUrl, apiKey, signal, grantTestCredits });
  } finally {
    signal.removeEventListener("abort", abortDev);
    killDev("SIGTERM");
    const kill = setTimeout(() => killDev("SIGKILL"), 4_000);
    try { await exited; }
    finally {
      clearTimeout(kill);
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
      creem.closeAllConnections();
      await new Promise<void>((ok) => creem.close(() => ok()));
      rmSync(work, { recursive: true, force: true });
    }
  }
}
