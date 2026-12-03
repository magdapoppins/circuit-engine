import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { firstAckCheck } from "../../src/mcp/check-tool";
import { firstAckResearch } from "../../src/mcp/research-tool";
import { firstAckBalance, type Config } from "../../src/mcp/client";
import { firstAckOrder } from "../../src/lib/orderkey/client";
import { normaliseNetlist } from "../../src/lib/orderkey/hash";
import type { CheckResult } from "../../src/lib/check/check";
import type { CheckLedger } from "../../src/lib/check/api";
import type { DemoCue } from "../../src/lib/api-events";

export const defaultBase = "http://127.0.0.1:3217";
export const root = fileURLToPath(new URL("../../", import.meta.url));
export const fixture = fileURLToPath(new URL("./", import.meta.url));
export type Source = "live agent" | "scripted agent";
export type FlowOptions = { baseUrl: string; apiKey: string; signal?: AbortSignal; grantTestCredits?: () => Promise<void> };
export type Reply = { text: string; error?: true };

export function loopbackBase(value = defaultBase): string {
  const match = /^http:\/\/(?:127\.0\.0\.1|localhost):(32[0-9]{2})\/?$/.exec(value);
  if (!match) throw new Error("FirstAck live demo requires an explicitly approved http://127.0.0.1:32xx origin.");
  return `http://127.0.0.1:${match[1]}`;
}

export function demoKey(value = process.env.KIT_DEMO_API_KEY): string {
  if (!value || !/^[\x21-\x7e]+$/.test(value)) throw new Error("Set KIT_DEMO_API_KEY in the process environment or .env.local.");
  return value;
}

const a0 = '      (node (ref "U3") (pin "7") (pinfunction "A0_7") (pintype "input"))\n';
const ground = '    (net (code "2") (name "/GND")\n';
const r1 = '(ref "R1") (value "4k7")';
export const edits = {
  fix: [{ old_text: a0, new_text: "" }, { old_text: ground, new_text: ground + a0 }],
  drift: [{ old_text: r1, new_text: r1.replace("4k7", "4k8") }],
};

export const toolSpecs = {
  firstack_research: { description: "Research stored FirstAck evidence for TMP1075 on ESP32. Free; no generation or payment.", inputSchema: z.strictObject({ mpn: z.literal("TMP1075"), mcu: z.literal("esp32").optional() }) },
  read_draft: { description: "Read only the scratch board.net and the immutable ESP32 Arduino firmware. No paths accepted.", inputSchema: z.strictObject({}) },
  edit_board: { description: "Apply one or two exact text replacements to scratch board.net; each old_text must occur once. No firmware edits.", inputSchema: z.strictObject({ replacements: z.array(z.strictObject({ old_text: z.string().min(1).max(2048), new_text: z.string().max(2048) })).min(1).max(2) }) },
  firstack_check: { description: "Run the current draft with FirstAck; no credentials or paths accepted. Call once at a time.", inputSchema: z.strictObject({}) },
  firstack_order: { description: "Submit the current draft to the mock order gate. Set run_check true only to check a corrected draft, obtain a private Order key and place the mock order. Without run_check, uses the retained key if any.", inputSchema: z.strictObject({ run_check: z.boolean().optional() }) },
};

// Only these fixed public sentences and the two fixture files can reach the model or the terminal.
export function createFlow(options: FlowOptions, source: Source, log: (text: string) => void = console.log) {
  const cfg: Config = { baseUrl: loopbackBase(options.baseUrl), apiKey: demoKey(options.apiKey), signal: options.signal };
  const dir = mkdtempSync(join(tmpdir(), "firstack-agent-"));
  const board = join(dir, "board.net");
  const sketch = join(dir, "firmware", "firmware.ino");
  cpSync(join(fixture, "board.net"), board);
  cpSync(join(fixture, "firmware"), join(dir, "firmware"), { recursive: true });
  const initial = readFileSync(board, "utf8");
  const firmware = readFileSync(sketch, "utf8");
  const fixed = normaliseNetlist(initial.replace(a0, "").replace(ground, ground + a0));
  const netlist = () => readFileSync(board, "utf8");
  const design = () => ({ netlist: netlist(), firmware_files: [{ path: "firmware.ino", content: firmware }], parts: { U3: "TMP1075" } });

  let stage: "start" | "no-key" | "unfunded" | "nack" | "ordered" | "done" = "start";
  let key: string | undefined;
  let passedBoard: string | undefined;
  let busy = false;
  let started = false;
  let researched = false;
  let failed = false;
  async function sendMarker(data: { source: Source } | { cue: DemoCue }) {
    const response = await fetch(`${cfg.baseUrl}/api/v1/events`, {
      method: "POST", redirect: "error", headers: { "x-api-key": cfg.apiKey, "content-type": "application/json" },
      body: JSON.stringify(data), signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(cfg.signal ? [cfg.signal] : [])]),
    });
    await response.body?.cancel();
    expect(response.status === 204);
  }
  async function storedResearch() {
    const research = await firstAckResearch(cfg, { mpn: "TMP1075", mcu: "esp32" });
    const prompt = research.data?.next_prompt;
    expect(!research.isError && research.data?.mpn === "TMP1075" && !!research.data.provenance &&
      typeof prompt === "string" && prompt.length <= 16_384);
    log(`Stored TMP1075 research read (${research.data.verdict === "proven" ? "proven" : "not proven"}); no charge.`);
    return { text: `${research.text}\n\n${prompt}` };
  }
  const denied = (text: string): Reply => ({ text, error: true });
  const report = (text: string): Reply => { log(text); return { text }; };
  function expect(ok: unknown): asserts ok { if (!ok) throw new Error("Unexpected FirstAck response"); }

  async function call(name: string, input: unknown): Promise<Reply> {
    if (busy) return denied("Wait for the previous tool response before making another call.");
    if (failed || cfg.signal?.aborted) return denied("Run stopped. Do not retry; reconcile the local ledger first.");
    if (!Object.hasOwn(toolSpecs, name)) return denied("Unknown FirstAck demo tool.");
    const parsed = toolSpecs[name as keyof typeof toolSpecs].inputSchema.safeParse(input);
    if (!parsed.success) return denied("Invalid FirstAck demo tool arguments.");
    busy = true;
    try {
      if (name === "firstack_research") {
        if (stage !== "start" || researched) return denied("Research once, before the first mock order.");
        started = true;
        await sendMarker({ source });
        const answer = await storedResearch();
        researched = true;
        return answer;
      }
      if (name === "read_draft") return { text: `board.net:\n${netlist()}\nfirmware/firmware.ino:\n${firmware}` };
      if (name === "edit_board") {
        if (stage !== "nack" && stage !== "ordered") return denied("Edit only after observing the NACK or after mock acceptance.");
        let next = netlist();
        for (const { old_text, new_text } of (parsed.data as { replacements: typeof edits.fix }).replacements) {
          if (next.split(old_text).length !== 2) return denied("old_text must match exactly once; read the draft again.");
          next = next.replace(old_text, () => new_text);
        }
        // Do not save/circulate arbitrary text supplied by the model. The only possible edits are
        // the A0 move and the one-byte R1 change; either half of the move may be made first.
        const allowed = stage === "nack"
          ? [initial, initial.replace(a0, ""), initial.replace(ground, ground + a0), initial.replace(a0, "").replace(ground, ground + a0)]
          : [passedBoard!.replace(r1, edits.drift[0].new_text)];
        if (!allowed.includes(next)) return denied("Only the A0 node move and post-pass R1 value digit change are in scope. Preserve the rest byte for byte.");
        writeFileSync(board, next);
        if (stage === "ordered") await sendMarker({ cue: "design-edited" });
        else if (normaliseNetlist(next) === fixed) await sendMarker({ cue: "strap-fixed" });
        return report("Edited scratch board.net; firmware unchanged.");
      }
      if (name === "firstack_check") {
        if (stage === "no-key") {
          const out = await firstAckCheck(cfg, design());
          expect(out.data?.status === "payment_required" && out.data.required === 20 && out.data.balance === 0);
          stage = "unfunded";
          report("Check HTTP 402: 20 credits required, balance 0; nothing debited.");
          if (options.grantTestCredits) {
            await options.grantTestCredits();
            await sendMarker({ cue: "test-funded" });
            return report("Local stand-in for human payment: granted test credits after HTTP 402; no money moved.");
          }
          return report("Operator action required: fund the loopback account separately. This demo never opens or pays a checkout.");
        }
        if (stage !== "unfunded") return denied("Run the initial mock order first. After the NACK, use firstack_order with run_check: true on the corrected draft.");
        const balance = await firstAckBalance(cfg, { wait_seconds: options.grantTestCredits ? 0 : 120, minimum_balance: 20 });
        expect(!balance.isError);
        if (balance.data?.minimum_met !== true) return denied("Funding not observed yet. No check was submitted.");
        await sendMarker({ cue: "check-start" });
        const out = await firstAckCheck(cfg, design());
        const run = out.data?.firmware as CheckResult["firmware"] | undefined;
        const ledger = out.data?.ledger as CheckLedger | undefined;
        const summary = out.data?.summary;
        expect(!out.isError && out.data?.verdict === "no_contact" && run?.host === "run" &&
          run.transactions.some((t) => t.address === 0x48 && !t.ack) && ledger?.credits === 20 && ledger.reversed === true &&
          typeof summary === "string" && /Firmware calls 0x48.*A0 is on \+3V3, which selects 0x49/.test(summary));
        stage = "nack";
        return report("Simulated I²C: firmware calls 0x48 → NACK; U3 A0 is on +3V3 (VDD), selecting 0x49. Debit reversed (20 credits); no Order key.");
      }
      const { run_check } = parsed.data as { run_check?: boolean };
      if (stage === "start" && !run_check) {
        if (!researched) return denied("Use firstack_research on TMP1075 for ESP32 first.");
        await sendMarker({ cue: "draft-ready" });
        const out = await firstAckOrder(cfg, design());
        expect(out.data?.status === "order_key_required" || out.data?.status === "payment_required");
        stage = "no-key";
        return report(`Order HTTP ${out.data?.http_status === 428 ? 428 : 402}: mock order refused without an Order key. Nothing is manufactured.`);
      }
      if (stage === "nack" && run_check) {
        if (normaliseNetlist(netlist()) !== fixed) return denied("The scratch board does not yet have the required address-strap correction.");
        passedBoard = netlist();
        await sendMarker({ cue: "check-start" });
        const out = await firstAckOrder(cfg, { ...design(), run_check: true });
        const ledger = out.data?.ledger as CheckLedger | undefined;
        expect(!out.isError && out.data?.status === "mock_accepted" && out.data.order === "mock-accepted" &&
          out.data.verdict === "contact" && ledger?.credits === 20 && ledger.reversed === false && typeof out.data.key === "string");
        key = out.data!.key as string;
        stage = "ordered";
        return report("Simulated I²C contact at 0x48. Charged 20 credits; Order key held privately. Order HTTP 200: mock accepted, nothing is manufactured.");
      }
      if (stage === "ordered" && !run_check) {
        if (netlist() !== passedBoard!.replace(r1, edits.drift[0].new_text)) return denied("Make the one-byte R1 value change before retrying with the held key.");
        const out = await firstAckOrder(cfg, { ...design(), key });
        expect(out.data?.http_status === 409 && Array.isArray(out.data.changed) && out.data.changed.join() === "netlist");
        stage = "done";
        return report("Order HTTP 409: netlist changed by one byte; the same Order key was refused.");
      }
      return denied("This tool does not fit the current step. Read the draft and follow the task sequence.");
    } catch {
      return stop("FirstAck returned an unexpected or incomplete response. Stopping; do not retry an ambiguous run.");
    } finally { busy = false; }
  }
  function stop(message: string) { failed = true; log(message); return denied(message); }
  return { dir, call, done: () => stage === "done", pristine: () => !started && !busy, close: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function runScriptedFlow(options: FlowOptions) {
  const flow = createFlow(options, "scripted agent");
  try {
    const steps = [
      ["firstack_research", { mpn: "TMP1075", mcu: "esp32" }],
      ["firstack_order", {}], ["firstack_check", {}], ["firstack_check", {}],
      ["edit_board", { replacements: edits.fix }], ["firstack_order", { run_check: true }],
      ["edit_board", { replacements: edits.drift }], ["firstack_order", {}],
    ] as const;
    for (const [name, args] of steps) if ((await flow.call(name, args)).error) throw new Error("Scripted FirstAck flow stopped.");
    if (!flow.done()) throw new Error("Scripted FirstAck flow incomplete.");
  } finally { flow.close(); }
}
