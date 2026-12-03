import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { CheckResult } from "./check/check";

const labels = {
  "GET /api/v1/balance": "Credit balance",
  "GET /api/v1/check": "Check capabilities",
  "GET /api/v1/history": "Part history",
  "GET /api/v1/items/{id}": "Driver item",
  "GET /api/v1/kit": "Stored kit",
  "GET /api/v1/kit/{id}": "Kit job poll",
  "GET /api/v1/ledger": "Credit ledger",
  "GET /api/v1/orderkey/{id}/verify": "Verify checked snapshot",
  "GET /api/v1/parts": "Part catalogue",
  "GET /api/v1/parts/{mpn}": "Part detail",
  "GET /api/v1/parts/{mpn}/alternatives": "Part alternatives",
  "GET /api/v1/parts/{mpn}/download": "Part download",
  "GET /api/v1/parts/{mpn}/atopile-package": "Stored atopile package",
  "GET /api/v1/parts/{mpn}/prompt": "Sourced prompt",
  "GET /api/v1/parts/{mpn}/research": "Stored part research",
  "GET /api/v1/parts/{mpn}/proposals": "Part proposals",
  "GET /api/v1/status": "Part status",
  "POST /api/v1/check": "Wiring check",
  "POST /api/v1/demo/item": "Demo item",
  "POST /api/v1/driver": "Driver run",
  "POST /api/v1/events": "Demo source marker",
  "POST /api/v1/kit": "Kit request",
  "POST /api/v1/order": "Mock order",
  "POST /api/v1/orderkey": "Wiring check for order",
  "POST /api/v1/parts/{mpn}/proposals": "Part proposal",
  "POST /api/v1/review": "Wiring review",
  "POST /api/v1/topup": "Credit checkout",
} as const;
export type ApiEventRoute = keyof typeof labels;
export type DemoEventSource = "live agent" | "scripted agent";
export const demoCues = {
  "draft-ready": "Draft ready: TMP1075 + ESP32, firmware calls 0x48.",
  "test-funded": "Test credits added by the local payment stand-in; no money moved.",
  "check-start": "Starting a wiring and firmware check on the simulated bus…",
  "strap-fixed": "Edited board.net: moved TMP1075 A0 from VDD to GND; firmware unchanged.",
  "design-edited": "Edited one byte in board.net: R1 4k7 → 4k8; reusing the same Order key.",
} as const;
export type DemoCue = keyof typeof demoCues;

type CheckVerdict = "contact" | "no_contact" | "cannot_judge" | "mismatch";
interface TraceEntry {
  phase?: "setup" | "loop";
  direction: "W" | "R";
  address: number;
  ack: boolean;
}
interface Display {
  source?: DemoEventSource;
  cue?: DemoCue;
  balance?: number;
  researchVerdict?: "proven" | "not_proven";
  checkVerdict?: CheckVerdict;
  strappedAddress?: number;
  targetCompiled?: boolean;
  examples?: { decoded: number; total: number };
  trace?: TraceEntry[];
  badge?: "passed";
  order?: "mock-accepted";
  kitStatus?: "running" | "done" | "error";
  kitProven?: boolean;
  kitReversed?: boolean;
}
interface Details {
  checkId?: string;
  kitId?: string;
  display?: Display;
}
export interface ApiEvent extends Details {
  id: string;
  time: string;
  route: ApiEventRoute;
  status: number;
  summary: string;
  creditsCharged: number;
  creditsReversed: number;
}
interface Scope extends Details {
  auth?: { partition: string; customerId: string };
  item?: { id: string; synchronousReversal: boolean };
  creditsCharged: number;
  creditsReversed: number;
}
interface Feed {
  ring: { sequence: number; event: ApiEvent }[];
  next: number;
  listeners: Set<() => void>;
}

export const EVENT_LIMITS = { keys: 128, eventsPerKey: 64, streams: 32, streamsPerKey: 4, heartbeatMs: 15_000 } as const;
// Route modules must share a process-local feed even if bundled as separate entry points.
const globals = globalThis as typeof globalThis & {
  __firstAckApiEvents?: { feeds: Map<string, Feed>; streams: number; scope: AsyncLocalStorage<Scope> };
};
const state = globals.__firstAckApiEvents ??= { feeds: new Map(), streams: 0, scope: new AsyncLocalStorage<Scope>() };
const partitionFor = (key: string) => createHash("sha256").update(key).digest("hex");

function feedFor(partition: string): Feed {
  let feed = state.feeds.get(partition);
  if (feed) state.feeds.delete(partition);
  else {
    if (state.feeds.size >= EVENT_LIMITS.keys) {
      // There are more key slots than allowed streams, so at least one slot is not in use.
      for (const [old, candidate] of state.feeds) {
        if (candidate.listeners.size === 0) {
          state.feeds.delete(old);
          break;
        }
      }
    }
    feed = { ring: [], next: 0, listeners: new Set() };
  }
  state.feeds.set(partition, feed);
  return feed;
}

const hex = (n: number) => `0x${n.toString(16).padStart(2, "0")}`;
function summarize(route: ApiEventRoute, status: number, display?: Display) {
  if (display?.source) return `Started ${display.source}.`;
  if (display?.cue) return demoCues[display.cue];
  if (route === "POST /api/v1/order") {
    if (status === 428 || status === 402) return "Mock order refused: no Order key.";
    if (status === 409) return "Mock order refused: design changed since the check passed.";
    if (display?.order) return "Mock order accepted; nothing is manufactured.";
  }
  if (status === 402 && (route === "POST /api/v1/check" || route === "POST /api/v1/orderkey")) {
    return "Payment required: check costs 20 credits, nothing debited.";
  }
  if (display?.checkVerdict === "contact") {
    const addr = display.strappedAddress === undefined ? "" : ` at ${hex(display.strappedAddress)}`;
    const examples = display.examples?.total ? ` · ${display.examples.decoded}/${display.examples.total} datasheet examples` : "";
    return `Contact${addr}${examples}${display.badge ? " · Order key issued" : ""}.`;
  }
  if (display?.checkVerdict === "no_contact") {
    const nack = display.trace?.find(t => !t.ack);
    if (nack && display.strappedAddress !== undefined && nack.address !== display.strappedAddress) {
      return `${hex(nack.address)} NACK · circuit strapped to ${hex(display.strappedAddress)}.`;
    }
    return "No contact in simulation.";
  }
  if (display?.researchVerdict) return display.researchVerdict === "proven"
    ? "Stored part research: proven in simulation · no charge."
    : "Stored part research: not proven · no charge.";
  if (display?.balance !== undefined) return `Balance: ${display.balance} credits.`;
  return labels[route];
}

function publish(partition: string, route: ApiEventRoute, status: number, scope: Scope) {
  const { checkId, kitId, display, creditsCharged, creditsReversed } = scope;
  const event: ApiEvent = {
    id: randomUUID(), time: new Date().toISOString(), route, status, summary: summarize(route, status, display), creditsCharged, creditsReversed,
    ...(checkId && { checkId }), ...(kitId && { kitId }), ...(display && { display }),
  };
  const feed = feedFor(partition);
  feed.ring.push({ sequence: feed.next++, event });
  if (feed.ring.length > EVENT_LIMITS.eventsPerKey) feed.ring.shift();
  for (const wake of feed.listeners) wake();
}

export function observeApiCall(route: ApiEventRoute, run: () => Promise<Response>): Promise<Response> {
  const scope: Scope = { creditsCharged: 0, creditsReversed: 0 };
  return state.scope.run(scope, async () => {
    const response = await run();
    if (scope.auth) publish(scope.auth.partition, route, response.status, scope);
    return response;
  });
}

export function noteApiCustomer(key: string, customerId: string) {
  const scope = state.scope.getStore();
  if (scope && !scope.auth) scope.auth = { partition: partitionFor(key), customerId };
}

/** Scope credit movements to the one item this call decides to charge, excluding sweeps and async settlement. */
export function trackApiItem(id: string, synchronousReversal: boolean) {
  const scope = state.scope.getStore();
  if (scope) scope.item = { id, synchronousReversal };
}

/** Called by the ledger only after a new movement has committed, not on idempotent repeats. */
export function noteApiMovement(customerId: string, id: string, kind: "debit" | "reverse", amount: number) {
  const scope = state.scope.getStore();
  if (!scope?.item || scope.item.id !== id || scope.auth?.customerId !== customerId || !Number.isFinite(amount) || amount < 0) return;
  if (kind === "debit") scope.creditsCharged += amount;
  else if (scope.item.synchronousReversal) scope.creditsReversed += amount;
}

export function noteApiCheck(verdict: string, id?: string, transactions?: readonly { phase?: string; direction: string; address: number; ack: boolean }[], check?: CheckResult) {
  const scope = state.scope.getStore();
  if (!scope || (verdict !== "contact" && verdict !== "no_contact" && verdict !== "cannot_judge" && verdict !== "mismatch")) return;
  if (id && /^chk_[a-f0-9]{16}$/.test(id)) scope.checkId = id;
  const display = scope.display ??= {};
  display.checkVerdict = verdict;
  if (transactions) display.trace = transactions.slice(0, 40).flatMap(({ phase, direction, address, ack }) =>
    (direction === "W" || direction === "R") && Number.isInteger(address) && address >= 0 && address <= 0x7f && typeof ack === "boolean"
      ? [{ direction, address, ack, ...(phase === "setup" || phase === "loop" ? { phase } : {}) }]
      : [],
  );
  if (check?.board.parts.length === 1) {
    const addr = check.board.parts[0].address;
    if (addr && /^0x[0-7][\da-f]$/i.test(addr)) display.strappedAddress = Number(addr);
  }
  if (check?.firmware.host === "run") display.targetCompiled = check.firmware.target_build.ok === true;
  if (check?.examples.total) display.examples = { decoded: check.examples.decoded, total: check.examples.total };
}

export function noteApiBalance(balance: number) {
  const scope = state.scope.getStore();
  if (scope && Number.isSafeInteger(balance) && balance >= 0) (scope.display ??= {}).balance = balance;
}

export function noteApiResearch(verdict: NonNullable<Display["researchVerdict"]>) {
  const scope = state.scope.getStore();
  if (scope) (scope.display ??= {}).researchVerdict = verdict;
}

export function noteApiBadge() {
  const scope = state.scope.getStore();
  if (scope) (scope.display ??= {}).badge = "passed";
}

export function noteApiMockOrder() {
  const scope = state.scope.getStore();
  if (scope) (scope.display ??= {}).order = "mock-accepted";
}

export function noteApiKit(id: string, status: NonNullable<Display["kitStatus"]>, proven?: boolean | null, reversed?: boolean) {
  const scope = state.scope.getStore();
  if (!scope || !/^kit_[a-f0-9]{16}$/.test(id)) return;
  scope.kitId = id;
  const display = scope.display ??= {};
  display.kitStatus = status;
  if (typeof proven === "boolean") display.kitProven = proven;
  if (typeof reversed === "boolean") display.kitReversed = reversed;
}

export function noteApiSource(source: DemoEventSource) {
  const scope = state.scope.getStore();
  if (scope) (scope.display ??= {}).source = source;
}

export function noteApiCue(cue: DemoCue) {
  const scope = state.scope.getStore();
  if (scope) (scope.display ??= {}).cue = cue;
}

/** Not a fan-out queue: a slow subscriber retains only a cursor and a one-frame Web Stream buffer. */
export function openApiEventStream(key: string, after: string | null, signal: AbortSignal): ReadableStream<Uint8Array> | null {
  const partition = partitionFor(key);
  if (state.streams >= EVENT_LIMITS.streams || (state.feeds.get(partition)?.listeners.size ?? 0) >= EVENT_LIMITS.streamsPerKey) return null;
  const feed = feedFor(partition);
  const encoder = new TextEncoder();
  const last = after ? feed.ring.find(({ event }) => event.id === after) : undefined;
  let cursor = last ? last.sequence + 1 : feed.ring[0]?.sequence ?? feed.next;
  let cleanup: () => void;
  let wake: () => void;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (signal.aborted) {
        controller.close();
        cleanup = wake = () => {};
        return;
      }
      let closed = false;
      wake = () => {
        if (closed || (controller.desiredSize ?? 0) <= 0 || !feed.ring.length) return;
        const first = feed.ring[0].sequence;
        const next = feed.ring[Math.max(0, cursor - first)];
        if (!next) return;
        const event = next.event;
        controller.enqueue(encoder.encode(`id: ${event.id}\nevent: api\ndata: ${JSON.stringify(event)}\n\n`));
        cursor = next.sequence + 1;
      };
      const heartbeat = setInterval(() => {
        wake();
        if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(": keepalive\n\n"));
      }, EVENT_LIMITS.heartbeatMs);
      heartbeat.unref();
      const abort = () => {
        cleanup();
        controller.close();
      };
      cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        signal.removeEventListener("abort", abort);
        feed.listeners.delete(wake);
        state.streams--;
      };
      state.streams++;
      feed.listeners.add(wake);
      signal.addEventListener("abort", abort, { once: true });
      // Flush response headers even when there is no history.
      controller.enqueue(encoder.encode(": connected\n\n"));
    },
    pull() { wake(); },
    cancel() { cleanup(); },
  });
}
