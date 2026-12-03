export interface PartPriceTagProps {
  /** What is priced: "kit" or "check". */
  label: string;
  credits: number;
  eur: number;
  /** Default: "only on a pass". */
  note?: string;
}

/** "kit 100 credits (EUR 9.50), only on a pass". */
export function PartPriceTag({ label, credits, eur, note = "only on a pass" }: PartPriceTagProps) {
  return (
    <span className="fa-price">
      <span className="fa-price-label">{label}</span> <b>{credits} credits</b> (EUR {eur.toFixed(2)}), {note}
    </span>
  );
}
