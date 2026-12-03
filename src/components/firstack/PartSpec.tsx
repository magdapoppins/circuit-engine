import type { ReactNode } from "react";
import type { Part, PartFact } from "@/lib/library/types";
import { FactTable } from "./FactTable";
import { PartBusTrace } from "./PartBusTrace";
import { PartCircuit } from "./PartCircuit";
import { PartDriverFiles } from "./PartDriverFiles";
import { PartGateVerdict } from "./PartGateVerdict";
import { PartMutationScore } from "./PartMutationScore";
import { PartPriceTag } from "./PartPriceTag";
import { PartRunHistory } from "./PartRunHistory";
import { PartStatusBadge } from "./PartStatusBadge";

export interface PartSpecProps {
  /** The library read model of one part (GET /api/v1/parts/:mpn, or getPart() on the server). */
  part: Part;
  /** "full": the whole sheet (the /library/[mpn] page). "compact": a side panel beside a board view. */
  mode?: "full" | "compact";
  /** Optional controls placed inside the sheet. PartSpec itself has no state and runs on server or client. */
  slots?: {
    /** Under the header: run again, check my board with this part. */
    actions?: ReactNode;
    /** Inside "Driver and circuit": the zip download control. */
    download?: ReactNode;
    /** After the facts table: the correction proposals panel. */
    proposals?: ReactNode;
    /** Compact mode only: the board can put its current mode's evidence above the cited facts. */
    compactHeader?: ReactNode;
    /** Compact mode only: replaces the default fact counts, mutation summary and full-sheet link. */
    compactFooter?: ReactNode;
  };
  /** Last cell of each fact row in full mode (e.g. a "propose a correction" link). */
  renderFactAction?: (fact: PartFact) => ReactNode;
}

/** Facts a side panel shows first: what you need to wire and talk to the part. */
const KEY_FACTS = /^(bus|addresses|protocol|byte_order|supply:|timing:conversion|circuit:pullup|circuit:decoupling|circuit:package|meas:[^:]+:(scale|formula))/;

/** The part's data sheet as FirstAck knows it. One component for the library page and for the board view's side panel. */
export function PartSpec({ part, mode = "full", slots, renderFactAction }: PartSpecProps) {
  const compact = mode === "compact";
  const disputed = part.facts.filter((fact) => fact.agreed === "disputed");
  const header = (
    <header className="fa-spec-head">
      <h1 className="fa-spec-mpn">{part.mpn}</h1>
      <p className="fa-spec-sub">
        {part.maker ?? "maker not read"} · {part.category === "not read" ? "no datasheet reading stored" : part.category}
        {part.measures.length ? ` · measures ${part.measures.join(", ")}` : ""}
      </p>
      <p className="fa-spec-status">
        <PartStatusBadge status={part.status} reason={part.status_reason} /> <span>{compact && part.status_reason.length > 150 ? `${part.status_reason.slice(0, 150)}…` : part.status_reason}</span>
      </p>
      <p className="fa-spec-line">
        Address: <b>{part.address ?? (part.addresses.slice(0, 4).join(", ") || "not read")}</b>
        {part.datasheet.url ? (
          <>
            {" · "}Datasheet: <a href={part.datasheet.url} target="_blank" rel="noreferrer">{part.datasheet.revision ?? "link"} ↗</a>
          </>
        ) : null}
      </p>
      <p className="fa-spec-prices">
        <PartPriceTag label="kit" credits={part.price.kit.credits} eur={part.price.kit.eur} />
        {" · "}
        <PartPriceTag label="check of your own board" credits={part.price.check.credits} eur={part.price.check.eur} />
      </p>
      {slots?.actions}
    </header>
  );

  if (compact) {
    const shown = [...disputed, ...part.facts.filter((fact) => fact.agreed !== "disputed" && KEY_FACTS.test(fact.key))].slice(0, 14);
    return (
      <aside className="fa-spec fa-spec-compact" data-status={part.status.replace(/ /g, "-")}>
        {slots?.compactHeader !== undefined ? slots.compactHeader : header}
        <FactTable facts={shown} compact />
        {slots?.compactFooter !== undefined ? slots.compactFooter : (
          <p className="fa-spec-more">
            {part.facts_count.agreed} agreed facts, {part.facts_count.disputed} disputed
            {part.mutation ? ` · ${part.mutation.rejected} of ${part.mutation.planted} planted faults rejected` : ""}
            {" · "}
            <a href={`/library/${encodeURIComponent(part.mpn)}`}>full sheet</a>
          </p>
        )}
      </aside>
    );
  }

  return (
    <article className="fa-spec fa-spec-full" data-status={part.status.replace(/ /g, "-")}>
      {header}
      <section id="facts">
        <h2>Facts ({part.facts_count.agreed} agreed, {part.facts_count.disputed} disputed)</h2>
        <p className="fa-note">Each fact is our reading of the manufacturer&apos;s datasheet, linked to the document it was read from. Disputed facts are shown and not used.</p>
        <FactTable facts={part.facts} renderAction={renderFactAction} />
        {slots?.proposals}
      </section>
      <section id="kit">
        <h2>Driver and circuit</h2>
        <div className="fa-spec-two">
          <PartDriverFiles files={part.driver.files} released={part.driver.released} note={part.driver.note} action={slots?.download} />
          <PartCircuit svg={part.circuit?.svg ?? null} straps={part.circuit?.straps} />
        </div>
      </section>
      <section id="gate">
        <h2>Last gate verdict</h2>
        <PartGateVerdict gate={part.gate} />
        <h3>Bus trace of the last pass (simulated bus)</h3>
        <PartBusTrace trace={part.last_pass_trace ?? (part.gate?.proven ? part.gate.trace : [])} caption="Simulated bus; the driver source runs natively against a sensor model built from the same datasheet reading." />
        <h3>Mutation score</h3>
        <PartMutationScore score={part.mutation} />
      </section>
      <section id="runs">
        <h2>Run history</h2>
        <PartRunHistory runs={part.run_history} />
        <p className="fa-note">Found in: {part.origins.join("; ")}.</p>
      </section>
    </article>
  );
}
