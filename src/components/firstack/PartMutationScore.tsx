import type { PartMutationScore as Score } from "@/lib/library/types";

export interface PartMutationScoreProps {
  score: Score | null;
}

/** Planted driver faults the gate rejected, and the ones it let through. A pass is never "proven correct". */
export function PartMutationScore({ score }: PartMutationScoreProps) {
  if (!score) return <p className="fa-empty">Not measured for this part.</p>;
  return (
    <div className="fa-mutation">
      <p>
        <b>{score.rejected} of {score.planted}</b> planted driver faults were rejected by the gate ({score.origin}).
        {score.planted > score.rejected ? ` ${score.planted - score.rejected} wrong driver(s) passed: a pass is agreement in simulation, not proof the driver is correct.` : ""}
      </p>
      {score.survivors.length ? (
        <ul>
          {score.survivors.map((survivor, index) => (
            <li key={index}><b>{survivor.fault}</b>: {survivor.why_it_survived}</li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
