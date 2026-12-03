import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { createFlow, demoKey, loopbackBase, root, runScriptedFlow, toolSpecs, type FlowOptions } from "../demos/agentflow/live-flow";
import { withAgentRehearsal } from "../demos/agentflow/live-rehearsal";
import { recordCompletedFlow } from "../demos/agentflow/live-record";

const prompt = `Research the TMP1075 for my ESP32 board. Call firstack_research (mpn TMP1075, mcu esp32) before opening the draft. Then prepare the draft for a mock fabrication order. Use only the registered FirstAck MCP tools. Make one tool call at a time; stop if the driver says to stop. Nothing is manufactured.
1. Try firstack_order without run_check; observe refusal without an Order key. Then call firstack_check on the untouched draft to hit the empty-balance 402. No checkout or payment tool: ask the operator for credits if necessary. Call firstack_check again to get the simulated failure on the original draft.
2. Use read_draft and diagnose the address mismatch. The shipping firmware must stay at 0x48. Edit the scratch board via edit_board: move only U3's A0 node from its current net to the correct net; place that exact line just after the destination net header. Preserve all other bytes. Use exact old_text/new_text pairs, including indentation and newline.
3. Call firstack_order with run_check:true to verify the corrected design and place a mock order. The tool holds the Order key privately. Never request it.
4. After the mock accepts, use edit_board to change only the last digit of R1's value from 4k7 to 4k8. Call firstack_order without run_check to reuse the held key and observe the 409. Do not reissue the key. Stop and summarize the result.`;

// Pass a short allowlist of seat/runtime settings, never KIT_* or dotenv values for the local service.
function claudeEnv(): NodeJS.ProcessEnv {
  const names = ["HOME", "PATH", "LANG", "LC_ALL", "USER", "TERM", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
    "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", "CLAUDE_CONFIG_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR"];
  return { ...Object.fromEntries(names.map((name) => [name, process.env[name]])), NODE_ENV: "production", MCP_TOOL_TIMEOUT: "300000", DISABLE_AUTOUPDATER: "1", DISABLE_TELEMETRY: "1" };
}

// Do not treat generic failures, rate limits, timeouts, tool errors, or raw text as a no-seat signal.
function noSeat(stdout: string): boolean {
  try {
    const result = JSON.parse(stdout);
    return result?.type === "result" && result.is_error === true && typeof result.result === "string" &&
      /^(?:Not logged in[.!]?(?: · Please run \/login)?|Please run \/login|Invalid API key · Please run \/login|Your account does not have access to Claude Code)[.!]?$/i.test(result.result.trim());
  } catch { return false; }
}

export async function runLiveAgent(options: FlowOptions) {
  const controller = new AbortController();
  const interrupt = () => controller.abort();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  let fallback = false;
  const flow = createFlow({ ...options, signal }, "live agent");
  const socket = join(flow.dir, "mcp.sock");
  const active = new Set<Promise<unknown>>();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  const server = createServer(async (req, res) => {
    try {
      if (req.method !== "POST" || !Object.hasOwn(toolSpecs, req.url?.slice(1) ?? "")) { res.writeHead(404).end(); return; }
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 32_768) { res.writeHead(413).end(); return; }
      }
      const pending = flow.call(req.url!.slice(1), JSON.parse(body));
      active.add(pending);
      const out = await pending.finally(() => active.delete(pending));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
    } catch { res.writeHead(400).end(); }
  });
  try {
    await new Promise<void>((ok, fail) => server.once("error", fail).listen(socket, ok));
    signal.throwIfAborted();
    const config = JSON.stringify({ mcpServers: { firstack: { type: "stdio", command: process.execPath,
      args: ["--import", join(root, "node_modules/tsx/dist/loader.mjs"), join(root, "scripts/agent-live-mcp.ts"), socket] } } });
    const args = ["-p", "--output-format", "json", "--no-session-persistence", "--restricted",
      "--disable-slash-commands", "--setting-sources", "", "--tools", "", "--system-prompt",
      "You are a hardware demo operator. Use only the registered FirstAck MCP tools. Secrets stay with the driver.",
      "--permission-mode", "dontAsk", "--permission-prompts", "none", "--strict-mcp-config", "--mcp-config", config,
      "--allowedTools", ...Object.keys(toolSpecs).map((name) => `mcp__firstack__${name}`),
      "--model", "claude-opus-5-5", "--effort", "medium", "--max-turns", "22", "--", prompt];
    // Capture stdout privately only to detect known no-seat failures; never log stdout, stderr or an exec error.
    const result = await new Promise<{ ok: boolean; noSeat: boolean }>((ok) => {
      execFile("claude", args, { cwd: flow.dir, env: claudeEnv(), signal, timeout: 600_000, maxBuffer: 256_000 },
        (error, stdout) => ok({ ok: !error, noSeat: error?.code === "ENOENT" || noSeat(stdout) }));
    });
    fallback = !signal.aborted && result.noSeat && flow.pristine();
    if (!fallback && (!result.ok || !flow.done() || signal.aborted)) {
      throw new Error("Live agent did not complete the verified tool sequence. No automatic retry; reconcile before rerunning.");
    }
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise<void>((ok) => server.close(() => ok()));
    await Promise.allSettled(active);
    flow.close();
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  if (fallback) {
    console.log("Claude seat unavailable before any service write; switching to scripted agent.");
    await runScriptedFlow(options);
  }
}

export async function agentLiveMain(flags: string[]) {
  let baseUrl: string | undefined;
  let rehearse = false;
  let scripted = false;
  let pio = false, cue = false;
  let recording: string | undefined;
  const usage = "Usage: pnpm agent:live [--rehearse [--pio] [--cue] [--record FILE]] [--scripted] [--base http://127.0.0.1:32xx]";
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--base" && flags[i + 1] && !baseUrl) baseUrl = flags[++i];
    else if (flags[i] === "--rehearse") rehearse = true;
    else if (flags[i] === "--scripted") scripted = true;
    else if (flags[i] === "--pio") pio = true;
    else if (flags[i] === "--cue") cue = true;
    else if (flags[i] === "--record" && flags[i + 1] && !recording) recording = flags[++i];
    else throw new Error(usage);
  }
  if (((pio || recording || cue) && !rehearse) || (cue && !process.stdin.isTTY)) throw new Error(usage);
  if (cue) demoKey(); // The operator needs a configured key to connect the browser without printing it.
  const origin = loopbackBase(baseUrl);
  const run = scripted ? runScriptedFlow : runLiveAgent;
  if (rehearse) await withAgentRehearsal({ baseUrl: origin, pio }, async options => {
    if (cue) {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      try { await terminal.question("Open Workstation, connect the Agent drawer, then press Enter. ", { signal: options.signal }); }
      finally { terminal.close(); }
    }
    await run(options);
    if (recording) await recordCompletedFlow(options, recording, pio);
  });
  else await run({ baseUrl: origin, apiKey: demoKey() });
  console.log("AGENTLIVE_DONE verified mock order and netlist drift refusal.");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await agentLiveMain(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error && /^(Usage:|Set KIT_DEMO_API_KEY|FirstAck live demo requires|Live agent did not complete|Scripted FirstAck flow stopped)/.test(error.message)
      ? error.message : "Agentlive stopped. See the safe progress lines; do not retry an ambiguous run.");
    process.exitCode = 1;
  }
}
