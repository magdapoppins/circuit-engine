import Image from "next/image";
import type { FactStatus, WallFact, WallRun } from "@/app/reader/recording";
import styles from "@/app/reader/reader.module.css";
import { ReaderFactChip } from "./ReaderFactChip";

const PRIORITY: Record<FactStatus, number> = { blocking: 0, disputed: 1, agreed: 2 };
const KIND = {
  address: "Addressing", register_map: "Register map", formula: "Formula", examples: "Worked examples",
  timing: "Timing", application: "Application circuit", pinout: "Pinout", front: "Overview", other: "Reference",
};

export function ReaderPageWall({ run, elapsed, settled, visible }: { run: WallRun; elapsed: number; settled: boolean; visible: WallFact[] }) {
  const factsByPage = new Map<number | null, WallFact[]>();
  for (const fact of visible) {
    const group = factsByPage.get(fact.page);
    if (group) group.push(fact);
    else factsByPage.set(fact.page, [fact]);
  }
  const sorted = (page: number | null) => {
    const facts = factsByPage.get(page) ?? [];
    return settled ? facts.sort((a, b) => PRIORITY[a.status] - PRIORITY[b.status]) : facts;
  };
  const list = (facts: WallFact[]) => (
    <ul className={styles.chips}>{facts.map((fact) => <ReaderFactChip key={fact.name} fact={fact} part={run.part} settled={settled} />)}</ul>
  );
  // Some pages have forty facts; keep that page's entire receipt one disclosure away.
  const chips = (facts: WallFact[]) => (
    <>
      {list(facts.slice(0, 3))}
      {facts.length > 3 && (
        <details>
          <summary>{facts.length - 3} more fact{facts.length === 4 ? "" : "s"}</summary>
          {list(facts.slice(3))}
        </details>
      )}
    </>
  );
  const unlocated = sorted(null);

  return (
    <section className={styles.wall} aria-labelledby="reader-wall-heading">
      <h2 id="reader-wall-heading">Datasheet pages</h2>
      <div className={styles.pages}>
        {run.pages.map((page, index) => {
          const facts = sorted(page.n);
          const hasRead = page.appearsAt !== null && page.appearsAt <= elapsed;
          return (
            <article key={page.n} id={`reader-page-${page.n}`} className={styles.page} data-read={hasRead}>
              <header><h3>Page {page.n}</h3><span>{KIND[page.kind]}</span></header>
              <div className={styles.pageBody}>
                <a className={styles.thumbnail} href={`${run.source}#page=${page.n}`} target="_blank" rel="noreferrer" aria-label={`Open ${run.part} datasheet page ${page.n} (PDF)`}>
                  <Image src={`/reader/${run.part}/${page.n}.jpg`} width={396} height={512} unoptimized loading={index < 4 ? "eager" : "lazy"} alt="" />
                </a>
                <div className={styles.pageFacts}>
                  {facts.length ? chips(facts) : <p>{settled ? (hasRead ? "No facts attributed here" : "No successful response") : (hasRead ? "Page read" : "Waiting for a reading")}</p>}
                </div>
              </div>
            </article>
          );
        })}
      </div>
      {unlocated.length > 0 && (
        <article className={styles.unlocated} id="reader-unlocated">
          <h3>No recorded page</h3>
          <p>These facts have no page pointer in the recording. They are not pinned to a thumbnail.</p>
          {chips(unlocated)}
        </article>
      )}
    </section>
  );
}
