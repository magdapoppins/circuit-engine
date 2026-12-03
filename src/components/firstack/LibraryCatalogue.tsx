"use client";
import { useMemo, useState } from "react";
import { filterParts } from "@/lib/library/filter";
import { PART_STATUSES, type PartStatus, type PartSummary } from "@/lib/library/types";
import { PartCard } from "./PartCard";

export interface LibraryCatalogueProps {
  parts: PartSummary[];
  categories: string[];
  /** Presets (from the URL: /library?q=&status=&category=). */
  initial?: { q?: string; status?: PartStatus | ""; category?: string };
}

/** The searchable, filterable catalogue: search by part number or function, filter by status and category. */
export function LibraryCatalogue({ parts, categories, initial }: LibraryCatalogueProps) {
  const [q, setQ] = useState(initial?.q ?? "");
  const [status, setStatus] = useState<PartStatus | "">(initial?.status ?? "");
  const [category, setCategory] = useState(initial?.category ?? "");
  const shown = useMemo(() => filterParts(parts, { q, status, category }), [parts, q, status, category]);
  const count = (wanted: PartStatus) => parts.filter((part) => part.status === wanted).length;
  return (
    <section className="fa-catalogue">
      <div className="fa-catalogue-controls">
        <label>
          Search <input type="search" value={q} onChange={(event) => setQ(event.target.value)} placeholder="part number or function, e.g. TMP117 or humidity" />
        </label>
        <fieldset>
          <legend>Status</legend>
          <button type="button" aria-pressed={status === ""} onClick={() => setStatus("")}>all ({parts.length})</button>
          {PART_STATUSES.map((name) => (
            <button key={name} type="button" aria-pressed={status === name} data-status={name.replace(/ /g, "-")} onClick={() => setStatus(status === name ? "" : name)}>
              {name} ({count(name)})
            </button>
          ))}
        </fieldset>
        <label>
          Category{" "}
          <select value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">all</option>
            {categories.map((name) => <option key={name} value={name}>{name}</option>)}
          </select>
        </label>
      </div>
      <p className="fa-catalogue-count">{shown.length} of {parts.length} parts</p>
      <ul className="fa-catalogue-list">
        <li className="fa-partcard fa-partcard-head" aria-hidden>
          <span>Part</span><span>Maker</span><span>Status</span><span>Measures</span><span>Address</span><span>Price to run</span>
        </li>
        {shown.map((part) => <PartCard key={part.mpn} part={part} />)}
      </ul>
      {shown.length ? null : <p className="fa-empty">No part matches. Use &quot;Request a part&quot; below to start a kit run for a new part number.</p>}
    </section>
  );
}
