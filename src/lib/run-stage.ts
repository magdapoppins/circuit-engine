import { AsyncLocalStorage } from "node:async_hooks";

export class StageTimeout extends Error {
  constructor(readonly stage: string) {
    super(`${stage} timed out`);
    this.name = "StageTimeout";
  }
}

const context = new AsyncLocalStorage<{ signal: AbortSignal; log: (line: string) => void }>();
export const stageSignal = () => context.getStore()?.signal;
export const stageLog = (line: string) => context.getStore()?.log(line);

/** Race operations that may ignore cancellation, while also passing the signal to those that can stop. */
export async function abortable<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let onAbort!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const result = Promise.resolve().then(() => { signal.throwIfAborted(); return work(); });
  try { return await Promise.race([result, stopped]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

/** Dates and wall time only; no input text, URLs, credentials or provider metrics. */
export async function runStage<T>(name: string, ms: number, work: () => Promise<T>, log = context.getStore()?.log ?? (() => {})): Promise<T> {
  const parent = stageSignal();
  const local = new AbortController();
  const signal = parent ? AbortSignal.any([parent, local.signal]) : local.signal;
  const started = performance.now();
  log(`[stage] ${new Date().toISOString()} start ${name}`);
  const timer = setTimeout(() => local.abort(new StageTimeout(name)), ms);
  let outcome = "done";
  try {
    const result = await context.run({ signal, log }, () => abortable(signal, work));
    // CPU-bound preparation can finish before a timer callback gets the event loop.
    if (performance.now() - started >= ms) local.abort(new StageTimeout(name));
    signal.throwIfAborted();
    return result;
  } catch (error) {
    outcome = error instanceof StageTimeout ? "timeout" : "error";
    throw error;
  } finally {
    clearTimeout(timer);
    log(`[stage] ${new Date().toISOString()} ${outcome} ${name} (${Math.round(performance.now() - started)} ms)`);
  }
}

/** The first failed branch cancels its siblings; never treat cancellation as a successful stage. */
export async function parallelStages<T extends readonly unknown[]>(...stages: { [K in keyof T]: () => Promise<T[K]> }): Promise<T> {
  const group = new AbortController();
  const parent = stageSignal();
  const signal = parent ? AbortSignal.any([parent, group.signal]) : group.signal;
  const log = context.getStore()?.log ?? (() => {});
  const results = await context.run({ signal, log }, () => Promise.allSettled(stages.map(async (work) => {
    try { return await abortable(signal, work); }
    catch (error) { group.abort(error); throw error; }
  })));
  signal.throwIfAborted();
  return results.map((result) => (result as PromiseFulfilledResult<unknown>).value) as unknown as T;
}
