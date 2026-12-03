"use client";
// Client logic shared by "request a part" and "run again": the customer's key, POST /api/v1/kit, and polling the job.
import { useCallback, useRef, useState, useSyncExternalStore } from "react";
import { apiKeyStore } from "@/lib/ui/apiKeyStore";

/** The customer's key from the browser store; always empty on the server. */
export function useLibraryKey(): string {
  return useSyncExternalStore(apiKeyStore.subscribe, apiKeyStore.get, apiKeyStore.getServer);
}

export type PartRunState =
  | { phase: "idle" }
  | { phase: "starting"; mpn: string }
  | { phase: "running"; mpn: string; progress: string[]; credits: number | null }
  | { phase: "done"; mpn: string; proven: boolean; verdict: string; credit_line: string }
  | { phase: "not_eligible"; mpn: string; reason: string; fix: string }
  | { phase: "payment_required"; mpn: string; required: number | null; balance: number | null; checkout_url: string | null }
  | { phase: "error"; mpn: string; message: string };

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? (value as Record<string, unknown>) : {});
const str = (value: unknown) => (typeof value === "string" ? value : "");
const num = (value: unknown) => (typeof value === "number" ? value : null);
const gateNames = { compile: "Compile", checks: "Circuit checks", firstContact: "First contact", examples: "Datasheet examples" };

/** Starts one kit run (the existing POST /api/v1/kit flow with its 422, 402 and 202 answers) and follows it. */
export function usePartRun(apiKey: string) {
  const [state, setState] = useState<PartRunState>({ phase: "idle" });
  const busy = useRef(false);

  const start = useCallback(async (rawMpn: string) => {
    const mpn = rawMpn.trim();
    if (!mpn || busy.current) return;
    if (!apiKey) return setState({ phase: "error", mpn, message: "No customer key in this browser. Add your API key first." });
    busy.current = true;
    setState({ phase: "starting", mpn });
    try {
      const headers = { "x-api-key": apiKey, "content-type": "application/json" };
      const response = await fetch("/api/v1/kit", { method: "POST", headers, body: JSON.stringify({ mpn }) });
      const body = record(await response.json().catch(() => null));
      if (response.status === 422) return setState({ phase: "not_eligible", mpn, reason: str(body.reason), fix: str(body.what_would_make_it_eligible) });
      if (response.status === 402) return setState({ phase: "payment_required", mpn, required: num(body.required), balance: num(body.balance), checkout_url: str(body.checkout_url) || null });
      if (response.status !== 202) return setState({ phase: "error", mpn, message: str(record(body.error).message) || `HTTP ${response.status}` });
      const poll = str(body.poll);
      if (!/^\/api\/v1\/kit\/kit_[a-f0-9]{16}$/.test(poll)) throw new Error("The kit API did not return a job link.");
      const credits = num(record(body.ledger).credits);
      setState({ phase: "running", mpn, progress: [], credits });
      const until = Date.now() + 10 * 60_000;
      while (Date.now() < until) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
        const answer = await fetch(poll, { redirect: "error", headers: { "x-api-key": apiKey } });
        const polled = record(await answer.json().catch(() => null));
        const job = record(polled.job);
        if (answer.status !== 200) return setState({ phase: "error", mpn, message: str(record(polled.error).message) || `HTTP ${answer.status}` });
        if (job.status === "running") {
          const gate = record(job.gate);
          const progress = Object.entries(gateNames).flatMap(([name, label]) => {
            const { pass } = record(gate[name]);
            return typeof pass === "boolean" ? [`${label}: ${pass ? "pass" : "did not pass"}`] : [];
          });
          setState({ phase: "running", mpn, progress, credits });
          continue;
        }
        const ledger = record(polled.ledger);
        const proven = job.proven === true;
        const amount = num(ledger.credits);
        return setState({
          phase: "done", mpn: str(job.mpn) || mpn, proven, verdict: str(job.verdict) || (job.status === "error" ? "The run could not finish." : proven ? "proven" : "not proven"),
          credit_line: ledger.reversed === true ? "reversed: debit returned" : proven && amount !== null ? `charged ${amount} on pass` : "No settled charge reported.",
        });
      }
      setState({ phase: "error", mpn, message: "Stopped waiting; the job may still be running. Check the run history before starting another run." });
    } catch (error) {
      setState({ phase: "error", mpn, message: error instanceof Error ? error.message : String(error) });
    } finally {
      busy.current = false;
    }
  }, [apiKey]);

  return { state, start, running: state.phase === "starting" || state.phase === "running" };
}
