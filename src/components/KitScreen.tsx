"use client";
// The one screen: a kit run, live. State and keys live here; the panels are in ./kit/panels.tsx.
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { apiKeyStore } from "@/lib/ui/apiKeyStore";
import { createKitClient } from "@/lib/ui/kitClient";
import { DEMO_PARTS, MUTATIONS, type KitRun, type Mutation, type PartHistory } from "@/lib/ui/kitTypes";
import { creditsAsEur } from "@/lib/ui/money";
import { CAPTION, TAGLINE, asOf, isoDate, withStrapMoved } from "@/lib/ui/view";
import { SiteNav } from "./firstack/SiteNav";
import { CircuitPanel, FactsPanel, LedgerPanel, RunPanel } from "./kit/panels";
import { useKitRun } from "./kit/useKitRun";

export interface KitScreenProps {
  mock: boolean;
  initialMpn: string;
  /** "pass" or a mutation: start that run on load (rehearsals, screenshots). */
  autorun?: string;
  mockBalance?: number;
  mockSpeed?: number;
  /** Server-side demo customer key (KIT_DEMO_API_KEY); a key typed in this browser wins. */
  demoKey?: string;
  /** Replay recorded real runs instead of calling the API (docs/MOCKS.md). */
  replay?: boolean;
}

export function KitScreen({ mock, initialMpn, autorun, mockBalance, mockSpeed, demoKey = "", replay = false }: KitScreenProps) {
  const typedKey = useSyncExternalStore(apiKeyStore.subscribe, apiKeyStore.get, apiKeyStore.getServer);
  const apiKey = typedKey || demoKey;
  const client = useMemo(() => createKitClient({ mock, replay, apiKey, mockBalance, mockSpeed }), [mock, replay, apiKey, mockBalance, mockSpeed]);
  const { state, balance, rows, session, start, reset, refreshMoney } = useKitRun(client);
  const [mpn, setMpn] = useState(initialMpn);
  const [editingKey, setEditingKey] = useState(false);
  const busy = state.phase === "starting" || state.phase === "running";

  // The kit stored for the part in the box: facts and drawing are on screen before any run. Its page history
  // (Keenable Time Machine) is asked for only when a kit is stored, so typing a part number costs nothing.
  const previewMpn = mpn.trim().toUpperCase();
  const canPreview = !!previewMpn && (mock || replay || !!apiKey);
  const [preview, setPreview] = useState<{ client: typeof client; mpn: string; kit: KitRun | null; failed?: boolean; history?: PartHistory | null } | null>(null);
  const currentPreview = canPreview && preview?.client === client && preview.mpn === previewMpn ? preview : null;
  const stored = currentPreview?.kit ?? null;
  const history = currentPreview?.history ?? null;
  const factsEmpty = !previewMpn ? "Enter a manufacturer part number."
    : !canPreview ? "Set a customer API key to view stored datasheet facts or run a kit."
    : !currentPreview ? "Looking for a stored kit…"
    : currentPreview.failed ? "Could not load the kit preview. Check your API key and connection."
    : stored ? "This kit has no datasheet facts to show."
    : "No kit is stored for this part. Run it to request a kit.";
  useEffect(() => {
    if (!canPreview) return;
    let alive = true;
    const timer = setTimeout(() => {
      void (client.stored?.(previewMpn) ?? Promise.resolve(null)).then(
        (kit) => {
          if (!alive) return;
          setPreview({ client, mpn: previewMpn, kit });
          if (kit) void (client.history?.(previewMpn) ?? Promise.resolve(null)).then(
            (history) => { if (alive) setPreview({ client, mpn: previewMpn, kit, history }); },
            () => undefined,
          );
        },
        () => { if (alive) setPreview({ client, mpn: previewMpn, kit: null, failed: true }); },
      );
    }, 250);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [canPreview, client, previewMpn]);
  const live = state.run;
  const matchingPreview = live?.mpn === stored?.mpn ? stored : null;
  // A running job sends only its own small SVG; the large drawing stays, with the break the job reports applied to it.
  const liveCircuit = (() => {
    if (!live) return null;
    if (live.circuit?.model || !matchingPreview?.circuit?.model) return live.circuit ?? matchingPreview?.circuit ?? null;
    const moved = withStrapMoved(matchingPreview.circuit.model, live.changed);
    return moved ? { ...matchingPreview.circuit, model: moved } : live.changed ? live.circuit : matchingPreview.circuit;
  })();
  const shown: KitRun | null = live ? { ...live, facts: live.facts.length ? live.facts : (matchingPreview?.facts ?? []), circuit: liveCircuit, status_line: live.status_line ?? matchingPreview?.status_line ?? null, source: matchingPreview?.source ?? null } : stored;

  const run = useCallback((mutate?: Mutation) => void start(mpn || initialMpn, mutate), [start, mpn, initialMpn]);

  const autoran = useRef(false);
  useEffect(() => {
    if (!autorun || autoran.current) return;
    // One tick later: the stored API key arrives right after hydration and replaces the client; a run started
    // with the first client would be dropped.
    const timer = setTimeout(() => {
      autoran.current = true;
      void start(initialMpn, MUTATIONS.find((m) => m.id === autorun)?.id);
    }, 0);
    return () => clearTimeout(timer);
  }, [autorun, initialMpn, start]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      const typing = !!target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA");
      if (event.key === "Enter") {
        if (typing && target?.dataset.role === "api-key") return;
        if (target?.tagName === "BUTTON" || target?.tagName === "A") return;
        event.preventDefault();
        run();
        return;
      }
      if (typing) return;
      const mutation = MUTATIONS.find((m) => m.key === event.key);
      if (mutation) run(mutation.id);
      else if (event.key === "r" || event.key === "R") reset();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [run, reset]);

  const verdict = state.run?.proven;
  const attributionKit = state.run ?? (!busy && stored?.mpn === mpn.trim().toUpperCase() ? stored : null);
  return (
    <div className={`screen ${verdict === true ? "is-proven" : verdict === false ? "is-unproven" : ""}`}>
      <SiteNav current="kit" />
      <header className="top">
        <div className="brand">
          <b>
            CIRCUIT <span>ENGINE</span>
          </b>
          <small>{TAGLINE}</small>
        </div>
        <label className="part">
          <span>Part number</span>
          <input value={mpn} onChange={(e) => setMpn(e.target.value.toUpperCase())} spellCheck={false} autoComplete="off" aria-label="Manufacturer part number" />
        </label>
        {mock || replay ? null : (
          <div className="picks" aria-label="Stored parts">
            {DEMO_PARTS.map((part) => (
              <button
                key={part.mpn}
                type="button"
                className={`pick ${mpn.trim().toUpperCase() === part.mpn ? "on" : ""}`}
                onClick={() => {
                  setMpn(part.mpn);
                  reset();
                }}
              >
                <b>{part.mpn}</b> {part.dated}
              </button>
            ))}
          </div>
        )}
        <button type="button" className="run-btn" onClick={() => run()}>
          {busy ? "RUNNING…" : "RUN"} <kbd>Enter</kbd>
        </button>
        {/* Always on screen: what kind of run this is and that no real money moves. */}
        <div className="caption" title="The generated sketch is built on the host and runs against a simulated I2C bus and sensor model; PlatformIO compiles the same sketch for ESP32. Payments are CREEM test-mode transactions.">
          {CAPTION}
        </div>
        <div className="grow" />
        {mock ? (
          <span className="mock-badge" title="Scripted TMP117 run and an in-memory ledger; nothing is simulated or charged. See docs/MOCKS.md">
            MOCK DATA
          </span>
        ) : replay ? (
          <span className="mock-badge" title="A recorded real run of this screen, played back; nothing runs and no credit moves. See docs/MOCKS.md">
            REPLAY of a run recorded
            <br />
            {asOf(client.recordedAt ?? "")}
          </span>
        ) : null}
        <div className="chip chip-balance" title="Credits on the customer's balance">
          <label>Balance</label>
          <b key={balance ?? "none"}>{balance ?? "—"}</b>
          <small>{balance === null ? "credits" : `credits · ${creditsAsEur(balance)}`}</small>
        </div>
        {mock || replay || (apiKey && !editingKey) ? null : (
        <div className={`chip chip-key ${apiKey ? "" : "chip-warn"}`}>
          <label>API key</label>
          {editingKey ? (
            <input
              data-role="api-key"
              autoFocus
              type="password"
              placeholder="pd_…"
              defaultValue={typedKey}
              onBlur={(e) => {
                apiKeyStore.set(e.target.value.trim());
                setEditingKey(false);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "Escape") (e.target as HTMLInputElement).blur();
              }}
            />
          ) : (
            <button type="button" onClick={() => setEditingKey(true)}>
              not set · click
            </button>
          )}
        </div>
        )}
      </header>

      <main className="cols">
        <FactsPanel run={shown} busy={busy} history={live && !matchingPreview ? null : history} emptyMessage={factsEmpty} />
        <CircuitPanel run={shown} busy={busy} active={state.mutate} onBreak={(m) => run(m)} />
        <RunPanel run={live} error={state.error} date={state.finishedOn ? isoDate(state.finishedOn) : ""} stored={(live ? matchingPreview : stored)?.source ?? null} starting={state.phase === "starting"} attributionKit={attributionKit} />
      </main>

      <LedgerPanel
        run={state.run}
        rows={rows}
        session={session}
        balance={balance}
        payment={state.payment}
        mock={mock}
        hasKey={!!apiKey || replay}
        starting={state.phase === "starting"}
        onMockPay={() => {
          client.simulateTopUp?.();
          reset();
          void refreshMoney();
        }}
      />
    </div>
  );
}
