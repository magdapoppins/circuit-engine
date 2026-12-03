"use client";
import { useState } from "react";
import type { PartFact, Proposal } from "@/lib/library/types";
import { useLibraryKey } from "./usePartRun";

export interface FactProposalPanelProps {
  mpn: string;
  /** The part's facts; the form offers each one. */
  facts: PartFact[];
  proposals: Proposal[];
  /** Fact preselected in the form (from ?fact=KEY). */
  initialFact?: string;
}

export interface FactProposalItemProps {
  proposal: Proposal;
  label: string;
  busy: boolean;
  disabled?: boolean;
  onRecheck: () => void;
}

/** One stored proposal with its "re-check with this correction" action and the outcome of the sandboxed run. */
export function FactProposalItem({ proposal, label, busy, disabled, onRecheck }: FactProposalItemProps) {
  const recheck = proposal.recheck;
  return (
    <li className="fa-proposal" data-outcome={recheck?.outcome.replace(/ /g, "-") ?? "not-run"}>
      <p>
        <b>{label}</b>: agreed <code>{proposal.current}</code> → proposed <code>{proposal.proposed}</code>{" "}
        (<a href={proposal.source_url} target="_blank" rel="noreferrer">source ↗</a>{proposal.page ? `, p. ${proposal.page}` : ""}) · {proposal.created_at.slice(0, 16).replace("T", " ")}
        {" · "}<span className="fa-proposal-status">proposal, not applied</span>
      </p>
      {proposal.note ? <p className="fa-note">{proposal.note}</p> : null}
      <button type="button" disabled={busy || disabled} onClick={onRecheck}>{busy ? "Running the gate in a sandbox…" : recheck ? "Re-check again" : "Re-check with this correction"}</button>
      {recheck ? (
        <div className="fa-proposal-recheck">
          <p><b>{recheck.outcome}</b> ({recheck.at.slice(0, 16).replace("T", " ")}): {recheck.detail}</p>
          {recheck.baseline ? <p className="fa-note">Without the correction: {recheck.baseline.proven ? "passes" : "does not pass"}. With it: {recheck.corrected?.proven ? "passes" : "does not pass"}{recheck.corrected?.examples ? ` (${recheck.corrected.examples.passed} of ${recheck.corrected.examples.total} printed examples)` : ""}. Sandboxed run on a simulated bus; the stored kit and the agreed facts were not changed.</p> : null}
        </div>
      ) : null}
    </li>
  );
}

/** Propose a correction to one fact (value + source URL + page). Stored as a proposal; nothing is overwritten. */
export function FactProposalPanel({ mpn, facts, proposals: initial, initialFact }: FactProposalPanelProps) {
  const apiKey = useLibraryKey();
  const [proposals, setProposals] = useState(initial);
  const [factKey, setFactKey] = useState(initialFact && facts.some((fact) => fact.key === initialFact) ? initialFact : (facts.find((fact) => fact.correctable)?.key ?? facts[0]?.key ?? ""));
  const [value, setValue] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [page, setPage] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const fact = facts.find((candidate) => candidate.key === factKey);
  const endpoint = `/api/v1/parts/${encodeURIComponent(mpn)}/proposals`;
  const post = async (body: Record<string, unknown>) => {
    const response = await fetch(endpoint, { method: "POST", headers: { "x-api-key": apiKey, "content-type": "application/json" }, body: JSON.stringify(body) });
    const parsed = (await response.json().catch(() => null)) as { proposal?: Proposal; error?: { message?: string } } | null;
    if (!response.ok || !parsed?.proposal) throw new Error(parsed?.error?.message ?? `HTTP ${response.status}`);
    return parsed.proposal;
  };
  const submit = async () => {
    setMessage("");
    setBusy("new");
    try {
      const proposal = await post({ fact_key: factKey, value, source_url: sourceUrl, page });
      setProposals((list) => [proposal, ...list]);
      setValue("");
      setMessage("Stored as a proposal. The agreed fact is unchanged.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };
  const recheck = async (id: string) => {
    setMessage("");
    setBusy(id);
    try {
      const updated = await post({ recheck: id });
      setProposals((list) => list.map((proposal) => (proposal.id === id ? updated : proposal)));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(null);
    }
  };
  if (!facts.length) return null;
  return (
    <section className="fa-proposals" id="propose">
      <h3>Propose a correction</h3>
      <p className="fa-note">Found a value that differs from the datasheet? Propose it with its source. It is stored as a proposal and never overwrites the agreed fact; a re-check runs the gate with your value in a sandbox and shows whether the stored driver still passes.</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <label>
          Fact{" "}
          <select value={factKey} onChange={(event) => setFactKey(event.target.value)}>
            {facts.map((candidate) => <option key={candidate.key} value={candidate.key}>{candidate.label}{candidate.correctable ? "" : " (no run can judge it)"}</option>)}
          </select>
        </label>
        <span className="fa-proposals-current">Agreed now: <code>{fact ? `${fact.value}${fact.unit ? ` ${fact.unit}` : ""}` : ""}</code></span>
        <label>Corrected value <input value={value} onChange={(event) => setValue(event.target.value)} required maxLength={200} placeholder={fact?.value ?? ""} /></label>
        <label>Source URL <input type="url" value={sourceUrl} onChange={(event) => setSourceUrl(event.target.value)} required placeholder="https://… datasheet PDF" /></label>
        <label>Page <input value={page} onChange={(event) => setPage(event.target.value)} maxLength={40} placeholder="e.g. 14" size={6} /></label>
        <button type="submit" disabled={busy !== null || !apiKey}>Store the proposal</button>
      </form>
      {message ? <p role="status">{message}</p> : null}
      {proposals.length ? (
        <ul className="fa-proposals-list">
          {proposals.map((proposal) => (
            <FactProposalItem key={proposal.id} proposal={proposal} label={facts.find((candidate) => candidate.key === proposal.fact_key)?.label ?? proposal.fact_key} busy={busy === proposal.id} disabled={!apiKey} onRecheck={() => void recheck(proposal.id)} />
          ))}
        </ul>
      ) : <p className="fa-empty">No proposals for this part yet.</p>}
    </section>
  );
}
