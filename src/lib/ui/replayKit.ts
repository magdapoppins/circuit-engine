// REPLAY MODE (?replay=1): the fallback for a dead backend or network on stage. Plays back one real passing run
// and one real "flip address pin" run of the stored kit, frame by frame as the screen saw them when they were
// recorded (scripts/record-replay.ts -> replayFixture.json). Nothing runs and no credit moves: the balance and
// the ledger rows are kept in memory. The screen shows "REPLAY of a run recorded <time>" whenever this is in use.
import type { KitClient, KitRun, LedgerRow, Mutation, StartResult } from "./kitTypes";

export interface ReplayRun {
  recorded_at: string;
  /** How long POST /api/v1/kit (the debit) took. */
  accepted_ms: number;
  credits: number;
  /** The run as each poll saw it; `ms` is counted from the click. */
  frames: { ms: number; run: KitRun }[];
}

export interface ReplayFixture {
  mpn: string;
  base: string;
  stored: KitRun;
  balance: number;
  pass: ReplayRun;
  fail: ReplayRun;
}

/** The stored kit's line says its runs are live; in replay they are not. */
const relabel = (run: KitRun): KitRun => ({ ...run, status_line: run.status_line && { ...run.status_line, text: "Kit generated earlier (stored). REPLAY: this run was recorded, it is not live." } });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export function createReplayClient(fixture: ReplayFixture, now: () => number = () => Date.now()): KitClient & { recordedAt: string } {
  let balance = fixture.balance;
  let seq = 0;
  const rows: LedgerRow[] = [];
  const runs = new Map<string, { recording: ReplayRun; mutate: Mutation | null; started: number; reversed: boolean; debit: string }>();
  const add = (kind: LedgerRow["kind"], amount: number, item_id: string, label: string, link: { reversal_of: string | null; reason: string | null } = { reversal_of: null, reason: null }) => {
    const id = `led_replay_${rows.length + 1}`;
    rows.unshift({ id, item_id, kind, amount, creem_tx_id: null, created_at: new Date(now()).toISOString(), label, ...link });
    return id;
  };
  return {
    mock: false,
    recordedAt: fixture.pass.recorded_at,
    async start(mpn: string, mutate?: Mutation): Promise<StartResult> {
      if (mpn.trim().toUpperCase() !== fixture.mpn.toUpperCase()) return { ok: false, kind: "error", message: `Replay holds recorded runs of ${fixture.mpn} only.` };
      if (mutate && mutate !== "flip-strap") return { ok: false, kind: "error", message: "Replay holds the passing run and the flipped address pin only." };
      const recording = mutate ? fixture.fail : fixture.pass;
      const started = now();
      await sleep(recording.accepted_ms);
      const id = `kit_replay_${++seq}`;
      balance -= recording.credits;
      const debit = add("debit", recording.credits, id, `kit ${fixture.mpn}${mutate ? ` (${mutate})` : ""}`);
      runs.set(id, { recording, mutate: mutate ?? null, started, reversed: false, debit });
      return { ok: true, id };
    },
    async get(id: string): Promise<KitRun> {
      const entry = runs.get(id);
      if (!entry) throw new Error(`unknown replay run ${id}`);
      const elapsed = now() - entry.started;
      const frames = entry.recording.frames;
      const frame = [...frames].reverse().find((f) => f.ms <= elapsed) ?? frames[0];
      if (frame.run.ledger.reversed && !entry.reversed) {
        entry.reversed = true;
        balance += entry.recording.credits;
        add("reverse", entry.recording.credits, id, `kit ${fixture.mpn} (${entry.mutate}) not proven`, { reversal_of: entry.debit, reason: frame.run.reason });
      }
      return { ...relabel(frame.run), id, ledger: { ...frame.run.ledger, debit_tx: null, balance } };
    },
    async stored(mpn: string) {
      return mpn.trim().toUpperCase() === fixture.mpn.toUpperCase() ? relabel(fixture.stored) : null;
    },
    async balance() {
      return balance;
    },
    async ledger() {
      return [...rows];
    },
  };
}
