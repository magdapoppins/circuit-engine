"use client";
import { useEffect, useState } from "react";
import type { Part } from "@/lib/library/types";
import { FactProposalPanel } from "./FactProposalPanel";
import { PartActions, PartDownload } from "./PartActions";
import { PartAlternatives } from "./PartAlternatives";
import { PartSpec } from "./PartSpec";
import { useLibraryKey } from "./usePartRun";

export interface LibraryPartDetailProps {
  /** Public part data, rendered before the browser loads any customer-specific fields. */
  part: Part;
  initialFact?: string;
}

type ViewerFields = Pick<Part, "driver" | "run_history" | "last_pass_trace">;

/** Full library sheet: fetch the customer's history and release status in the browser only. */
export function LibraryPartDetail(props: LibraryPartDetailProps) {
  const apiKey = useLibraryKey();
  // Remount the viewer and its actions immediately on key or part changes so old results cannot flash.
  return <PartDetailView key={JSON.stringify([props.part.mpn, apiKey])} {...props} apiKey={apiKey} />;
}

function PartDetailView({ part, initialFact, apiKey }: LibraryPartDetailProps & { apiKey: string }) {
  const [viewer, setViewer] = useState<ViewerFields | "unavailable" | null>(null);
  const { api } = part.links;

  useEffect(() => {
    if (!apiKey) return;
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch(api, {
          headers: { "x-api-key": apiKey },
          cache: "no-store",
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { part: loaded } = (await response.json()) as { part: Part };
        if (!controller.signal.aborted) setViewer({ driver: loaded.driver, run_history: loaded.run_history, last_pass_trace: loaded.last_pass_trace });
      } catch {
        if (!controller.signal.aborted) setViewer("unavailable");
      }
    };
    void load();
    return () => controller.abort();
  }, [api, apiKey]);

  const displayed = viewer && viewer !== "unavailable" ? { ...part, ...viewer } : part;
  return (
    <>
      {viewer === "unavailable" ? <p className="fa-note" role="status">Could not load your library history. Check your API key. Showing public details.</p> : null}
      <PartSpec
        part={displayed}
        mode="full"
        renderFactAction={(fact) => <a href={`?fact=${encodeURIComponent(fact.key)}#propose`}>propose a correction</a>}
        slots={{
          actions: <PartActions mpn={part.mpn} checkHref={part.links.check} kitCredits={part.price.kit.credits} />,
          download: <PartDownload mpn={part.mpn} href={part.links.download} disabled={!displayed.driver.files.length} />,
          proposals: <FactProposalPanel key={initialFact} mpn={part.mpn} facts={part.facts} proposals={part.proposals} initialFact={initialFact} />,
        }}
      />
      <PartAlternatives mpn={part.mpn} apiKey={apiKey} />
    </>
  );
}
