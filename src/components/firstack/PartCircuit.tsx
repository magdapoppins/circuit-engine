export interface PartCircuitProps {
  /** The drawing as SVG text (our own rendering of the circuit description). */
  svg: string | null;
  /** How the address pins are tied, in words. */
  straps?: string | null;
}

/** The draft circuit drawing. Always labelled a draft: it compiles and passes consistency checks, nothing more. */
export function PartCircuit({ svg, straps }: PartCircuitProps) {
  if (!svg) return <p className="fa-empty">No circuit is stored for this part.</p>;
  return (
    <figure className="fa-circuit">
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img alt="Draft circuit" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`} />
      <figcaption>Draft circuit from the datasheet{straps ? `; ${straps}` : ""}. Not a fabrication guarantee.</figcaption>
    </figure>
  );
}
