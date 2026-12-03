import { type WallRun, type WallFact } from "@/app/reader/recording";
import styles from "@/app/reader/reader.module.css";
import { READER_STATUS } from "./ReaderFactChip";

export function ReaderCounters({ run, elapsed, settled, visible }: { run: WallRun; elapsed: number; settled: boolean; visible: WallFact[] }) {
  const completed = run.readings.filter((ends) => ends <= elapsed).length;
  return (
    <>
      <dl className={styles.counters}>
        <div><dt>Pages</dt><dd>{run.pages.length} <small>/ {run.pageCount} in PDF</small></dd></div>
        <div><dt>Readings</dt><dd>{completed} <small>/ {run.readings.length} finished</small></dd></div>
        {(["agreed", "disputed", "blocking"] as const).map((status) => (
          <div key={status} data-status={status}>
            <dt><span className={styles.statusIcon} aria-hidden="true">{READER_STATUS[status].icon}</span> {READER_STATUS[status].label}</dt>
            <dd>{settled ? visible.filter((fact) => fact.status === status).length : "–"}</dd>
          </div>
        ))}
      </dl>
      <p className={styles.countersNote}>
        Readings counts the image readings of the pages: three by Kimi K3.1 Pro and three by GLM 5.4, four requests each. The second model is an independent reader, so agreement is not one model repeating itself. A fact&apos;s votes also count the text readings: 9/9 votes means every image and text reading gave the same value.
      </p>
    </>
  );
}
