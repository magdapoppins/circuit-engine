// A QR code of a link, drawn as inline SVG. Colours come from tokens.css (--qr-paper, --qr-ink).
import { useMemo } from "react";
import { qrMatrix } from "@/lib/ui/qr";

const QUIET = 3;

export function QrCode({ value, label }: { value: string; label: string }) {
  const qr = useMemo(() => qrMatrix(value), [value]);
  const side = qr.size + QUIET * 2;
  return (
    <svg className="qr" viewBox={`${-QUIET} ${-QUIET} ${side} ${side}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect className="qr-paper" x={-QUIET} y={-QUIET} width={side} height={side} />
      <path className="qr-ink" d={qr.path} />
    </svg>
  );
}
