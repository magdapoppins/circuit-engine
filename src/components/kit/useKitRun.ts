"use client";
// Runs one kit job against a KitClient and keeps the screen's state: the run, the balance, the ledger, a 402.
// The job's gate results are the real ones; the screen releases them one lamp at a time (LAMP_STEP_MS apart)
// so a run that finishes in two seconds is still read in order, and the verdict and the money land together.
import { useCallback, useEffect, useRef, useState } from "react";
import { GATES, type KitClient, type KitRun, type LedgerRow, type Mutation, type PaymentRequired } from "@/lib/ui/kitTypes";
import { decidedGates, revealRun } from "@/lib/ui/view";

export interface KitState {
  phase: "idle" | "starting" | "running" | "done";
  run: KitRun | null;
  mutate: Mutation | null;
  payment: PaymentRequired | null;
  error: string | null;
  /** Local date the run finished. */
  finishedOn: Date | null;
}

const IDLE: KitState = { phase: "idle", run: null, mutate: null, payment: null, error: null, finishedOn: null };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
export const LAMP_STEP_MS = 500;

export function useKitRun(client: KitClient) {
  const [state, setState] = useState<KitState>(IDLE);
  const [balance, setBalance] = useState<number | null>(null);
  const [rows, setRows] = useState<LedgerRow[]>([]);
  /** Ids of the runs started in this browser session: the ledger panel counts these only. */
  const [session, setSession] = useState<string[]>([]);
  const token = useRef(0);

  const moneySeq = useRef(0);
  const refreshMoney = useCallback(async (signal?: AbortSignal): Promise<LedgerRow[] | null> => {
    const mine = ++moneySeq.current;
    try {
      const [b, l] = await Promise.all([client.balance(signal), client.ledger(signal)]);
      // An older answer never overwrites a newer one.
      if (signal?.aborted || mine !== moneySeq.current) return null;
      setBalance(b);
      setRows(l);
      return l;
    } catch {
      // The money chips keep their last value.
      return null;
    }
  }, [client]);

  const invalidate = useCallback(() => {
    token.current++;
    moneySeq.current++;
  }, []);
  useEffect(() => {
    void refreshMoney();
    return invalidate;
  }, [invalidate, refreshMoney]);

  const payment = state.payment;
  useEffect(() => {
    if (!payment?.checkout_url || client.mock || client.recordedAt) return;
    // Checkout may finish on another device. Watch the ledger but never retry the debit on the user's behalf.
    const controller = new AbortController();
    const limit = setTimeout(() => controller.abort(), 300_000);
    let next: ReturnType<typeof setTimeout>;
    const poll = async () => {
      if (controller.signal.aborted) return;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
      // A balance can change before the matching webhook is booked. Keep refreshing the receipt.
      await refreshMoney(signal);
      if (!controller.signal.aborted) next = setTimeout(poll, 3_000);
    };
    next = setTimeout(poll, 3_000);
    return () => {
      controller.abort();
      clearTimeout(limit);
      clearTimeout(next);
    };
  }, [client, payment, refreshMoney]);

  const start = useCallback(
    async (mpn: string, mutate?: Mutation) => {
      const mine = ++token.current;
      const alive = () => mine === token.current;
      setState({ ...IDLE, phase: "starting", mutate: mutate ?? null });
      const started = await client.start(mpn.trim(), mutate);
      if (!alive()) return;
      if (!started.ok) {
        setState({ ...IDLE, mutate: mutate ?? null, payment: started.kind === "payment_required" ? started.payment : null, error: started.kind === "error" ? started.message : null });
        void refreshMoney();
        return;
      }
      setSession((ids) => [...ids, started.id]);
      void refreshMoney();
      let failures = 0;
      let latest: KitRun | null = null;
      let released = 0;
      let releasedAt = 0;
      const step = client.mock ? 150 : LAMP_STEP_MS;
      while (alive()) {
        try {
          // Once the job is done there is nothing more to fetch: only the remaining lamps are released.
          if (latest?.status !== "done") latest = await client.get(started.id);
          if (!alive()) return;
          failures = 0;
          const run: KitRun = latest;
          const now = Date.now();
          if (released < decidedGates(run) && now - releasedAt >= step) {
            released++;
            releasedAt = now;
            if (released === 1) void refreshMoney();
          }
          const verdict = run.status === "done" && released >= GATES.length && now - releasedAt >= step;
          setState((s) => ({ ...s, phase: verdict ? "done" : "running", run: revealRun(run, released, verdict), finishedOn: verdict ? new Date() : null }));
          if (verdict) {
            // A refused run's reversal is settled with CREEM after the verdict: re-read the ledger until its row is
            // there, so the card, the rows and the totals show the same money (at most about 30 s).
            for (let i = 0; i < 30 && alive(); i++) {
              const ledger = await refreshMoney();
              if (run.proven !== false || ledger?.some((r) => r.kind === "reverse" && r.item_id === started.id)) return;
              await sleep(1000);
            }
            return;
          }
        } catch (error) {
          if (!alive()) return;
          if (++failures >= 5) {
            setState((s) => ({ ...s, phase: "idle", error: `Lost the run: ${error instanceof Error ? error.message : String(error)}` }));
            return;
          }
        }
        await sleep(100);
      }
    },
    [client, refreshMoney],
  );

  const reset = useCallback(() => {
    token.current++;
    setState(IDLE);
    void refreshMoney();
  }, [refreshMoney]);

  return { state, balance, rows, session, start, reset, refreshMoney };
}
