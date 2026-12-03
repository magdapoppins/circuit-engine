"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { factLabel, factValue, REPLAY_SECONDS, type WallRun } from "@/app/reader/recording";
import styles from "@/app/reader/reader.module.css";
import { ReaderCounters } from "./ReaderCounters";
import { ReaderIna219Example } from "./ReaderFactChip";
import { ReaderPageWall } from "./ReaderPageWall";
import { SiteNav } from "./SiteNav";

export function ReaderWall({ runs, initialPart }: { runs: WallRun[]; initialPart: string }) {
  const [part, setPart] = useState(initialPart);
  const [elapsed, setElapsed] = useState(REPLAY_SECONDS);
  const [play, setPlay] = useState<{ start: number; offset: number } | null>(null);
  const run = runs.find((entry) => entry.part === part) ?? runs[0];
  const settled = elapsed >= REPLAY_SECONDS;
  const visible = settled ? run.facts : run.facts.filter((fact) => fact.appearsAt <= elapsed);
  const blocking = settled ? visible.filter((fact) => fact.status === "blocking") : [];

  useEffect(() => {
    if (!play) return;
    const timer = window.setInterval(() => {
      const next = Math.min(REPLAY_SECONDS, play.offset + (performance.now() - play.start) / 1000);
      setElapsed(next);
      if (next >= REPLAY_SECONDS) setPlay(null);
    }, 100);
    return () => window.clearInterval(timer);
  }, [play]);

  function selectPart(next: string) {
    if (next === part) return;
    setPart(next);
    setPlay(null);
    setElapsed(REPLAY_SECONDS);
    const url = new URL(window.location.href);
    url.searchParams.set("part", next);
    url.hash = "";
    window.history.replaceState(null, "", url);
  }

  function toggleReplay() {
    if (play) {
      setPlay(null);
    } else {
      const offset = settled ? 0 : elapsed;
      setElapsed(offset);
      setPlay({ start: performance.now(), offset });
    }
  }

  return (
    <main className={styles.surface}>
      <div className={styles.container}>
        <header className={styles.header}>
          <div>
            <p className={styles.eyebrow}>CIRCUIT ENGINE / EVIDENCE</p>
            <h1>Datasheet reading wall</h1>
            <p>Recorded run on Verda (Kimi K3.1 Pro + GLM 5.4), 3 Dec</p>
          </div>
          <div className={styles.pageLinks}>
            <SiteNav current="reader" />
            <Link href="/">Back to CIRCUIT ENGINE ↗</Link>
          </div>
        </header>
        <nav className={styles.parts} aria-label="Recorded parts">
          {runs.map((entry) => (
            <button type="button" key={entry.part} aria-pressed={entry.part === part} onClick={() => selectPart(entry.part)}>{entry.part}</button>
          ))}
        </nav>
        <section className={styles.overview} aria-labelledby="reader-part-heading">
          <div className={styles.partHeading}>
            <h2 id="reader-part-heading">{run.part}</h2>
            <div className={styles.sourceLinks}>
              {part !== "INA219" && <button type="button" className={styles.textButton} onClick={() => selectPart("INA219")}>See the INA219 unit mismatch →</button>}
              <a href={run.source} target="_blank" rel="noreferrer">Manufacturer’s datasheet ↗</a>
            </div>
          </div>
          <ReaderCounters run={run} elapsed={elapsed} settled={settled} visible={visible} />
          <div className={styles.controls}>
            <button type="button" className={styles.play} onClick={toggleReplay}>{play ? "Pause" : settled ? "Replay · 20 s" : "Resume"}</button>
            <input aria-label="Replay position in seconds" aria-valuetext={`${Math.floor(elapsed)} of ${REPLAY_SECONDS} seconds`} type="range" min={0} max={REPLAY_SECONDS} step={0.1} value={Math.floor(elapsed * 10) / 10} onChange={(event) => { setPlay(null); setElapsed(Number(event.target.value)); }} />
            <span className={styles.clock} aria-hidden="true">{Math.floor(elapsed)} / {REPLAY_SECONDS} s</span>
            <button type="button" className={styles.skip} disabled={settled} onClick={() => { setPlay(null); setElapsed(REPLAY_SECONDS); }}>Show result</button>
          </div>
          <div className={styles.runMeta}>
            <p role="status">{settled ? `Vote complete · ${run.failed} of ${run.requests} requests failed` : play ? "Playing recorded readings…" : "Replay paused"}</p>
            <p>Recorded finish: <time dateTime={run.finishedAt}>{run.finishedAt.slice(11, 19)} UTC</time></p>
          </div>
          {blocking.length > 0 && (
            <div className={styles.blockers} data-status="blocking">
              <b><span className={styles.statusIcon} aria-hidden="true">!</span> BLOCKING</b>
              <ul aria-label="Blocking facts">
                {blocking.map((fact) => (
                  <li key={fact.name}>
                    <a href={fact.page ? `#reader-page-${fact.page}` : "#reader-unlocated"}>{factLabel(fact.name, part)}</a>
                    {fact.candidates?.length ? (
                      <span>
                        {" "}· the readings disagree: {fact.candidates.map((candidate) => `${factValue(fact.name, candidate.value)} (${candidate.votes} vote${candidate.votes === 1 ? "" : "s"})`).join(", ")}
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
              <span>Unsettled code facts: the driver needs one value, and no value has a majority. This recording alone cannot qualify a kit: a kit uses a fact only when the readings agree or a run on the simulated bus settles it, and this replay runs no firmware.</span>
            </div>
          )}
        </section>
        {part === "INA219" && <ReaderIna219Example />}
        <ReaderPageWall key={part} run={run} elapsed={elapsed} settled={settled} visible={visible} />
        <details className={styles.method}>
          <summary>How to read this replay</summary>
          <p>Each image reading is a set of four requests from one model. Text readings were also included in the vote, but are not counted as image readings. Disputed excludes facts already counted as blocking.</p>
          <p>The audit preserves the run’s finish time and response durations, not each request’s start or finish timestamp. The 20-second replay is paced by those durations with cached responses first and untimed facts shown at settlement. It does not show exact arrival order.</p>
          <p>Green means agreed by vote or settled by a run. In these four recordings, no fact was settled by a run. Agreement is not verification; this replay does not run firmware or validate wiring.</p>
        </details>
      </div>
    </main>
  );
}
