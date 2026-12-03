import type { ReactNode } from "react";
import type { PartFact } from "@/lib/library/types";
import { FactSourceCite } from "./FactSourceCite";

export interface FactRowProps {
  fact: PartFact;
  /** Compact: label, then value with a short source under it (two columns, for a narrow panel). */
  compact?: boolean;
  /** Extra cell at the end of the row (e.g. a "propose a correction" link). */
  action?: ReactNode;
}

/** One fact: label, value with unit, its source, how it was agreed. A disputed fact is marked and lists what was seen. */
export function FactRow({ fact, compact, action }: FactRowProps) {
  return (
    <tr className="fa-fact" data-agreed={fact.agreed.replace(/ /g, "-")}>
      <th scope="row">{fact.label}</th>
      <td className="fa-fact-value">
        {fact.agreed === "disputed" ? (
          <>
            <span className="fa-fact-flag">DISPUTED</span> {(fact.seen ?? [fact.value]).map((seen, index) => <code key={index}>{seen}</code>)}
          </>
        ) : (
          <>
            {fact.value}
            {fact.unit ? ` ${fact.unit}` : ""}
          </>
        )}
        {compact ? <small className="fa-fact-source"><FactSourceCite source={fact.source} short /></small> : null}
      </td>
      {compact ? null : <td><FactSourceCite source={fact.source} /></td>}
      {compact ? null : (
        <td className="fa-fact-agreed" title={fact.agreed_detail}>
          {fact.agreed}
          <small>{fact.agreed_detail}</small>
        </td>
      )}
      {action !== undefined ? <td className="fa-fact-action">{action}</td> : null}
    </tr>
  );
}
