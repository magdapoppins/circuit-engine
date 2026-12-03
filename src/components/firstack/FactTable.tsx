import type { ReactNode } from "react";
import type { FactGroup, PartFact } from "@/lib/library/types";
import { FactRow } from "./FactRow";

export interface FactTableProps {
  facts: PartFact[];
  compact?: boolean;
  /** Rendered in the last cell of each row. */
  renderAction?: (fact: PartFact) => ReactNode;
}

const GROUPS: [FactGroup, string][] = [
  ["disputed", "Disputed (not used)"], ["bus", "Bus"], ["supply", "Supply"], ["timing", "Timing"], ["measurement", "Measurement"],
  ["examples", "Printed examples"], ["circuit", "Circuit"], ["pins", "Pins"], ["registers", "Registers"], ["commands", "Commands"],
];

/** The facts table, grouped; disputed facts first so they cannot be missed. */
export function FactTable({ facts, compact, renderAction }: FactTableProps) {
  if (!facts.length) return <p className="fa-empty">No datasheet reading is stored for this part.</p>;
  return (
    <table className="fa-facts">
      <thead>
        <tr>
          <th>Fact</th>
          <th>{compact ? "Value and source" : "Value"}</th>
          {compact ? null : <th>Source</th>}
          {compact ? null : <th>How agreed</th>}
          {renderAction ? <th /> : null}
        </tr>
      </thead>
      {GROUPS.map(([group, title]) => {
        const rows = facts.filter((fact) => fact.group === group);
        if (!rows.length) return null;
        return (
          <tbody key={group} data-group={group}>
            <tr className="fa-facts-group">
              <th colSpan={5}>{title} ({rows.length})</th>
            </tr>
            {rows.map((fact) => <FactRow key={fact.key} fact={fact} compact={compact} action={renderAction ? renderAction(fact) : undefined} />)}
          </tbody>
        );
      })}
    </table>
  );
}
