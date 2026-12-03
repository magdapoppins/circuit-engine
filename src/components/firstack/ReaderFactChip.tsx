import Image from "next/image";
import { useRef } from "react";
import { factLabel, factValue, type WallFact } from "@/app/reader/recording";
import styles from "@/app/reader/reader.module.css";

export const READER_STATUS = {
  agreed: { label: "Agreed", icon: "✓" },
  disputed: { label: "Disputed", icon: "?" },
  blocking: { label: "BLOCKING", icon: "!" },
  pending: { label: "Reading", icon: "·" },
};

export function ReaderFactChip({ fact, part, settled }: { fact: WallFact; part: string; settled: boolean }) {
  const status = settled ? fact.status : "pending";
  const { icon, label } = READER_STATUS[status];
  const value = fact.value === null ? "No settled value" : factValue(fact.name, fact.value);
  return (
    <li className={styles.chip} data-status={status}>
      <span className={styles.statusIcon} aria-label={label} role="img">{icon}</span>
      <div>
        <b>{factLabel(fact.name, part)}</b>
        {settled && (
          <>
            <div className={styles.chipValue}>{value}</div>
            {fact.candidates?.length ? (
              <details>
                <summary>{fact.status === "agreed" ? (fact.settled_by === "run" ? "Settled by run" : "Agreed by vote") : label} · {fact.candidates.length} candidate{fact.candidates.length === 1 ? "" : "s"}</summary>
                <ul className={styles.candidates}>
                  {fact.candidates.map((candidate, index) => <li key={index}>{factValue(fact.name, candidate.value)} · {candidate.votes} vote{candidate.votes === 1 ? "" : "s"}</li>)}
                </ul>
                {fact.decided_by && <p>{fact.decided_by}</p>}
              </details>
            ) : (
              <small>{fact.settled_by === "run" ? "Settled by run" : `${fact.votes.for}/${fact.votes.of} votes`}</small>
            )}
          </>
        )}
      </div>
    </li>
  );
}

const ina219Crop = {
  src: "/reader/INA219/figure-28.png",
  width: 600,
  height: 197,
  unoptimized: true,
};

export function ReaderIna219Example() {
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  function openCrop() {
    dialog.current?.showModal();
    closeButton.current?.focus();
  }

  return (
    <aside className={styles.example} aria-labelledby="reader-ina219-heading">
      <div>
        <p className={styles.eyebrow}>INA219 · PAGE 25 · FIGURE 28</p>
        <h2 id="reader-ina219-heading">Bypass capacitance: milli vs. micro</h2>
        <dl className={styles.comparison}>
          <div><dt>PDF text layer</dt><dd><code>0.1 mF</code></dd></div>
          <div><dt>Figure reading</dt><dd><strong>0.1 µF</strong></dd></div>
        </dl>
        <p>The text layer mistranscribes the bypass capacitor’s <strong>µ (micro)</strong> as <strong>m (milli)</strong>: taken literally, it gives a capacitance <strong>1,000× too large</strong>. It also turns the 3.3 kΩ pull-up labels into <code>3.3kW</code>.</p>
        <p><strong>Separate from the conversion-time blocker:</strong> this crop explains the capacitance error, not which timing value the driver needs.</p>
      </div>
      <button type="button" className={styles.exampleImage} ref={trigger} aria-haspopup="dialog" onClick={openCrop}>
        <Image {...ina219Crop} loading="eager" alt="" />
        <span>Enlarge Figure 28</span>
      </button>
      <dialog className={styles.cropDialog} ref={dialog} aria-labelledby="reader-ina219-crop-heading" onClose={() => trigger.current?.focus()}>
        <div className={styles.cropHeader}>
          <h3 id="reader-ina219-crop-heading">INA219 · Figure 28 crop</h3>
          <button type="button" ref={closeButton} onClick={() => dialog.current?.close()}>Close</button>
        </div>
        <Image {...ina219Crop} alt="Crop of Figure 28 showing a 0.1 µF bypass capacitor and two 3.3 kΩ pull-up resistors" />
      </dialog>
    </aside>
  );
}
