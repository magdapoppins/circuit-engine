import type { PartSummary } from "@/lib/library/types";
import { PartPriceTag } from "./PartPriceTag";
import { PartStatusBadge } from "./PartStatusBadge";

export interface PartCardProps {
  part: PartSummary;
  /** Where the card links to. Default: /library/<mpn>. */
  href?: string;
}

/** One catalogue row: part number, maker, status, what it measures, address, price to run. */
export function PartCard({ part, href }: PartCardProps) {
  return (
    <li className="fa-partcard" data-status={part.status.replace(/ /g, "-")}>
      <a className="fa-partcard-mpn" href={href ?? `/library/${encodeURIComponent(part.mpn)}`}>{part.mpn}</a>
      <span className="fa-partcard-maker">{part.maker ?? "maker not read"}</span>
      <PartStatusBadge status={part.status} reason={part.status_reason} />
      <span className="fa-partcard-measures">{part.measures.length ? part.measures.join(", ") : "no datasheet reading stored"}</span>
      <span className="fa-partcard-address">{part.address ?? (part.addresses.length ? part.addresses.slice(0, 4).join(", ") : "address not read")}</span>
      <span className="fa-partcard-price">
        <PartPriceTag label="kit" credits={part.price.kit.credits} eur={part.price.kit.eur} />
      </span>
      <span className="fa-partcard-reason">{part.status_reason}</span>
    </li>
  );
}
