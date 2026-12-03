import type { PartStatus } from "@/lib/library/types";

export interface PartStatusBadgeProps {
  status: PartStatus;
  /** Shown as a tooltip: why the part has this status. */
  reason?: string;
}

/** One of: proven | not proven | cannot judge | not run. Placeholder styling: restyle through [data-status]. */
export function PartStatusBadge({ status, reason }: PartStatusBadgeProps) {
  return (
    <span className="fa-status" data-status={status.replace(/ /g, "-")} title={reason}>
      {status}
    </span>
  );
}
