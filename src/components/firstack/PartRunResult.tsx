"use client";
import type { PartRunState } from "./usePartRun";

export interface PartRunResultProps {
  state: PartRunState;
}

/** What a started kit run answered: progress, the verdict with its credit line, the 422 reason, or the 402 checkout link. */
export function PartRunResult({ state }: PartRunResultProps) {
  if (state.phase === "idle") return null;
  return (
    <div className="fa-runresult" data-phase={state.phase} role="status">
      {state.phase === "starting" ? <p>Starting a kit run for {state.mpn}…</p> : null}
      {state.phase === "running" ? (
        <>
          <p>Running {state.mpn}{state.credits !== null ? `: ${state.credits} credits debited, reversed if it does not pass` : ""}…</p>
          <ol>{state.progress.map((line, index) => <li key={index}><code>{line}</code></li>)}</ol>
        </>
      ) : null}
      {state.phase === "done" ? (
        <>
          <p><b>{state.proven ? "Proven in simulation" : "Not proven"}</b>: {state.verdict}</p>
          <p><b>{state.credit_line}</b></p>
          <p><a href={`/library/${encodeURIComponent(state.mpn)}`}>Open {state.mpn} in the library</a></p>
        </>
      ) : null}
      {state.phase === "not_eligible" ? (
        <>
          <p><b>Cannot run {state.mpn}</b> (HTTP 422, nothing debited): {state.reason}</p>
          <p>{state.fix}</p>
        </>
      ) : null}
      {state.phase === "payment_required" ? (
        <>
          <p><b>Payment required</b> (HTTP 402, nothing debited): this run needs {state.required ?? "more"} credits and the balance is {state.balance ?? "unknown"}.</p>
          {state.checkout_url ? <p><a href={state.checkout_url} target="_blank" rel="noreferrer">Top up at the CREEM checkout (test mode) ↗</a>, then run it again.</p> : null}
        </>
      ) : null}
      {state.phase === "error" ? <p><b>Could not run {state.mpn}</b>: {state.message}</p> : null}
    </div>
  );
}
