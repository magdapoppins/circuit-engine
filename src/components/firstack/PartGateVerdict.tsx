import type { PartGate } from "@/lib/library/types";

export interface PartGateVerdictProps {
  gate: PartGate | null;
}

/** The last gate verdict with its evidence: each gate part, pass or fail with its reason, and what was simulated. */
export function PartGateVerdict({ gate }: PartGateVerdictProps) {
  if (!gate) return <p className="fa-empty">No gate run is recorded for this part.</p>;
  return (
    <div className="fa-gate" data-proven={gate.proven}>
      <p className="fa-gate-verdict">{gate.verdict}</p>
      <p className="fa-gate-origin">
        {gate.origin}
        {gate.date ? `, ${gate.date.slice(0, 10)}` : ""}
        {gate.address ? `, part answered at ${gate.address}` : ""}
        {gate.examples ? `, ${gate.examples.passed} of ${gate.examples.total} printed examples` : ""}
      </p>
      {gate.parts.length ? (
        <ul className="fa-gate-parts">
          {gate.parts.map((part) => (
            <li key={part.name} data-pass={part.pass}>
              <b>{part.name}</b> <span className="fa-gate-lamp">{part.pass ? "pass" : "FAIL"}</span> <span>{part.reason}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <p className="fa-gate-simulated">{gate.simulated}</p>
    </div>
  );
}
