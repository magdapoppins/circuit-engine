"use client";
import { useState } from "react";
import { PartPriceTag } from "./PartPriceTag";
import { PartRunResult } from "./PartRunResult";
import { useLibraryKey, usePartRun } from "./usePartRun";

export interface LibraryRequestBoxProps {
  /** Part numbers already in the library: asking for one of them links to it instead of starting a run. */
  known: string[];
  price: { credits: number; eur: number };
}

/** "Request a part": starts a kit run for a part number that is not in the library yet. */
export function LibraryRequestBox({ known, price }: LibraryRequestBoxProps) {
  const [mpn, setMpn] = useState("");
  const apiKey = useLibraryKey();
  const { state, start, running } = usePartRun(apiKey);
  const typed = mpn.trim().toUpperCase().replace(/\s+/g, "");
  const existing = known.find((candidate) => candidate === typed);
  return (
    <form
      className="fa-request"
      onSubmit={(event) => {
        event.preventDefault();
        if (!existing) void start(mpn);
      }}
    >
      <h2>Request a part</h2>
      <p>
        Not in the library? Give the manufacturer part number of an I2C sensor. We read its datasheet, generate the driver and the circuit, and run them against each other.{" "}
        <PartPriceTag label="kit" credits={price.credits} eur={price.eur} note="charged only when it passes" />.
      </p>
      <label>
        Part number <input name="mpn" value={mpn} onChange={(event) => setMpn(event.target.value)} placeholder="e.g. TMP119" autoComplete="off" maxLength={60} />
      </label>{" "}
      <button type="submit" disabled={!apiKey || running || !typed || !!existing}>{running ? "Running…" : "Start a kit run"}</button>
      {existing ? <p><a href={`/library/${encodeURIComponent(existing)}`}>{existing} is already in the library</a>.</p> : null}
      <PartRunResult state={state} />
    </form>
  );
}
