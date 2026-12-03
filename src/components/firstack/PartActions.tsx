"use client";
import { useState } from "react";
import { PartRunResult } from "./PartRunResult";
import { useLibraryKey, usePartRun } from "./usePartRun";

export interface PartActionsProps {
  mpn: string;
  /** Workstation's Order key panel; the viewer supplies their own files and part mapping. */
  checkHref: string;
  kitCredits: number;
}

/** The part page's buttons: run again (a kit run, charged only on a pass) and check my board with this part. */
export function PartActions({ mpn, checkHref, kitCredits }: PartActionsProps) {
  const apiKey = useLibraryKey();
  const { state, start, running } = usePartRun(apiKey);
  return (
    <div className="fa-actions">
      <button type="button" disabled={!apiKey || running} onClick={() => void start(mpn)}>{running ? "Running…" : `Run again (${kitCredits} credits, only on a pass)`}</button>{" "}
      <a className="fa-actions-check" href={checkHref}>Open board check in Workstation</a>
      <PartRunResult state={state} />
      {state.phase === "done" ? <p><a href="">Reload to see the new run in the history</a></p> : null}
    </div>
  );
}

export interface PartDownloadProps {
  mpn: string;
  /** /api/v1/parts/:mpn/download */
  href: string;
  disabled?: boolean;
}

/** Downloads the driver and the circuit as one zip. The API answers 403 until the customer has a kept debit for the part. */
export function PartDownload({ mpn, href, disabled }: PartDownloadProps) {
  const apiKey = useLibraryKey();
  const [message, setMessage] = useState("");
  const download = async () => {
    setMessage("");
    try {
      const response = await fetch(href, { headers: { "x-api-key": apiKey } });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null;
        return setMessage(body?.error?.message ?? `HTTP ${response.status}`);
      }
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = `circuit-engine-${mpn}.zip`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    }
  };
  return (
    <div className="fa-download">
      <button type="button" disabled={!apiKey || disabled} onClick={() => void download()}>Download driver + circuit (zip)</button>
      {message ? <p role="status">{message}</p> : null}
    </div>
  );
}
