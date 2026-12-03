import type { BusTransaction } from "@/lib/library/types";

export interface PartBusTraceProps {
  trace: BusTransaction[];
  /** Shown under the trace: what was simulated. */
  caption?: string;
}

/** The I2C transactions of a run on the simulated bus: direction, address, ACK/NACK, bytes. */
export function PartBusTrace({ trace, caption }: PartBusTraceProps) {
  if (!trace.length) return <p className="fa-empty">No bus trace is stored for this part (the trace comes with a gate run of a stored kit).</p>;
  return (
    <figure className="fa-trace">
      <ol>
        {trace.map((t, index) => (
          <li key={index} data-ack={t.ack}>
            <code>{t.direction === "W" ? "write" : "read "} {t.address} {t.ack ? "ACK " : "NACK"} {t.bytes}</code>
          </li>
        ))}
      </ol>
      {caption ? <figcaption>{caption}</figcaption> : null}
    </figure>
  );
}
