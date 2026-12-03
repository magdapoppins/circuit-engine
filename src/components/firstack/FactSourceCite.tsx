import type { FactSource } from "@/lib/library/types";

export interface FactSourceCiteProps {
  source: FactSource;
  /** Leave out revision and fetch time (compact lists). */
  short?: boolean;
}

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};

/** Where a fact was read: the datasheet link, page or printed row when known, revision and fetch time. */
export function FactSourceCite({ source, short }: FactSourceCiteProps) {
  if (!source.url) return <span className="fa-cite fa-cite-none">source not recorded</span>;
  return (
    <span className="fa-cite">
      <a href={source.url} target="_blank" rel="noreferrer">{host(source.url)} ↗</a>
      {source.page !== null ? <span>, p. {source.page}</span> : null}
      {source.section ? <span className="fa-cite-section">, {source.section}</span> : null}
      {!short && source.revision ? <span className="fa-cite-rev">, {source.revision}</span> : null}
      {!short && source.fetched_at ? <span className="fa-cite-time">, read {source.fetched_at.slice(0, 16).replace("T", " ")} UTC</span> : null}
    </span>
  );
}
