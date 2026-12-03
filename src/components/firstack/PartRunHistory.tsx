import type { PartRun } from "@/lib/library/types";

export interface PartRunHistoryProps {
  runs: PartRun[];
}

export interface PartLedgerLineProps {
  run: PartRun;
}

/** The credit line of one run ("charged 100 on pass" / "reversed: reason") with its ledger rows. */
export function PartLedgerLine({ run }: PartLedgerLineProps) {
  return (
    <span className="fa-ledgerline" data-kind={run.ledger.some((row) => row.kind === "reverse") ? "reversed" : run.ledger.length ? "charged" : "none"}>
      <b>{run.credit_line}</b>
      {run.ledger.map((row, index) => (
        <small key={index}>
          {row.kind === "debit" ? "−" : "+"}{row.amount} credits {row.kind}{row.creem_tx_id ? (row.creem_tx_id.startsWith("seed_") ? " · SEEDED, no CREEM transaction" : ` · CREEM ${row.creem_tx_id}`) : ""} · {row.at.slice(0, 19).replace("T", " ")}
        </small>
      ))}
    </span>
  );
}

/** Run history, newest first: when, what kind of run, outcome, and the credit line. */
export function PartRunHistory({ runs }: PartRunHistoryProps) {
  if (!runs.length) return <p className="fa-empty">No runs recorded.</p>;
  return (
    <table className="fa-runs">
      <thead>
        <tr><th>When</th><th>Run</th><th>Outcome</th><th>Credits</th></tr>
      </thead>
      <tbody>
        {runs.map((run) => (
          <tr key={run.id} data-outcome={run.outcome.replace(/ /g, "-")}>
            <td>{run.at ? run.at.slice(0, 16).replace("T", " ") : "not recorded"}</td>
            <td>{run.kind === "kit" ? "kit run" : run.kind === "fleet" ? "fleet batch" : "driver batch"}</td>
            <td><b>{run.outcome}</b><small>{run.detail}</small></td>
            <td><PartLedgerLine run={run} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
