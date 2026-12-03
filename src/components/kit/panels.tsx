"use client";
// The four panels of the kit screen. Presentation only: every class comes from src/app/screen.css and every
// colour, size and font from src/app/tokens.css.
import { Fragment, useEffect, useRef } from "react";
import { GATES, MUTATIONS, type KitRun, type KitSource, type LedgerRow, type Mutation, type PartHistory, type PaymentRequired } from "@/lib/ui/kitTypes";
import { CREDIT_PACK, PRICE_LINE, creditsAsEur, eur, eurOf } from "@/lib/ui/money";
import { BADGE_PROVEN, BADGE_UNPROVEN, NOT_PROVEN_LINE, PROVEN_SUB, UNPROVEN_SUB, asOf, breakOutcome, compileDetail, debitOf, domainOf, hexAddress, historyLine, lamps, linkedRows, moneyText, proofLevelText, readingLabel, rowsOfRun, sessionRows, shortTime, shortTx, sourceLabel, totals, traceText } from "@/lib/ui/view";
import { CircuitDrawing } from "./CircuitDrawing";
import { BillingReference } from "../firstack/BillingReference";
import { ProviderAttribution } from "../firstack/ProviderAttribution";
import { QrCode } from "./QrCode";

function Panel({ title, note, className, children }: { title: string; note?: React.ReactNode; className?: string; children: React.ReactNode }) {
  return (
    <section className={`panel ${className ?? ""}`}>
      <h2 className="panel-title">
        <span>{title}</span>
        {note ? <span className="panel-note">{note}</span> : null}
      </h2>
      {children}
    </section>
  );
}

/** Keeps a scrolling pane at its newest line. */
function useStickToEnd(dep: number) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [dep]);
  return ref;
}

/** A disputed fact recorded as raw JSON ({"key":"reg:0x06:reset",...}) is shown as words. */
function factText(value: string): string {
  if (!value.startsWith("{")) return value;
  try {
    const key = (JSON.parse(value) as { key?: unknown }).key;
    return typeof key === "string" ? `${key.replace(/:/g, " ")}: the two readings differ` : value;
  } catch {
    return value;
  }
}

/** Where the facts came from. Only this kit's own numbers; a line whose data is missing is not drawn. */
function SourceBox({ source, history }: { source: KitSource; history: PartHistory | null }) {
  const page = historyLine(history);
  const facts = source.agreed !== null ? `${source.agreed} facts agreed by two readings${source.disputed ? ` · ${source.disputed} disputed` : ""}` : null;
  const where = [domainOf(source.url), source.read_at ? `read ${asOf(source.read_at)}` : null].filter(Boolean).join(" · ");
  return (
    <div className="source">
      <b>Found and read through Keenable</b>
      {facts ? <span>{facts}</span> : null}
      {where ? <span>{where}</span> : null}
      {page ? (
        <span className="source-history">
          <i>Keenable Time Machine</i> {page}
        </span>
      ) : null}
      {source.watched ? <span className="source-watch">watched for changes (Keenable monitor)</span> : null}
    </div>
  );
}

export function FactsPanel({ run, busy, history, emptyMessage }: { run: KitRun | null; busy: boolean; history: PartHistory | null; emptyMessage: string }) {
  const facts = run?.facts ?? [];
  // Facts that arrive one by one keep the newest in view; a whole list at once (a stored kit) starts at the top.
  const ref = useRef<HTMLDivElement>(null);
  const seen = useRef(0);
  useEffect(() => {
    if (ref.current) ref.current.scrollTop = facts.length === seen.current + 1 ? ref.current.scrollHeight : facts.length > seen.current ? 0 : ref.current.scrollTop;
    seen.current = facts.length;
  }, [facts.length]);
  const status = run?.status_line ?? null;
  const lifecycle = status?.lifecycle && status.lifecycle.toLowerCase() !== "unknown" ? status.lifecycle : null;
  return (
    <Panel title="Datasheet" note={run?.source ? "via Keenable" : undefined} className="facts">
      {run?.source ? <SourceBox source={run.source} history={history} /> : null}
      <div className="facts-list" ref={ref}>
        {facts.length === 0 ? <p className="empty" role="status">{busy ? "Waiting for datasheet facts…" : emptyMessage}</p> : null}
        {facts.map((fact, index) => (
          <article key={`${fact.name}-${index}`} className={`fact fact-${fact.state}`}>
            <header>
              <span className="fact-name">{fact.name}</span>
              {fact.source_url ? (
                <a className="fact-source" href={fact.source_url} target="_blank" rel="noreferrer">
                  {sourceLabel(fact.source_url, fact.page)} ↗
                </a>
              ) : (
                <span className="fact-source unknown">no source</span>
              )}
              {fact.state === "disputed" ? <span className="tag tag-disputed">disputed</span> : null}
            </header>
            <p className="fact-value">{factText(fact.value)}</p>
          </article>
        ))}
      </div>
      {/* Lifecycle only, and only when it is known. Price and stock are not shown on this screen. */}
      {lifecycle ? (
        <div className="status-line">
          <span className="status-cell">
            <label>Lifecycle</label>
            <b>{lifecycle}</b>
          </span>
          {status?.as_of ? <span className="status-asof">as of {asOf(status.as_of)}</span> : null}
        </div>
      ) : null}
    </Panel>
  );
}

export function CircuitPanel({ run, busy, active, onBreak }: { run: KitRun | null; busy: boolean; active: Mutation | null; onBreak: (m: Mutation) => void }) {
  const circuit = run?.circuit ?? null;
  const outcome = breakOutcome(run);
  // A part without an address pin has no strap to flip: the button says so instead of running the unbroken kit.
  const noStrap = !!circuit?.model && circuit.model.straps.length === 0;
  return (
    <Panel title="Circuit" note="draft circuit from the datasheet" className="circuit">
      <div className="circuit-paper">
        {circuit?.model ? (
          <CircuitDrawing model={circuit.model} />
        ) : circuit?.svg ? (
          // The API's own drawing, when it sent no circuit JSON. An <img> keeps whatever the SVG contains from running in the page.
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img className="circuit-svg" alt={`Generated circuit for ${run?.mpn ?? "the part"}`} src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(circuit.svg)}`} />
            {run?.changed ? <div className="circuit-changed">CHANGED · {run.changed}</div> : null}
          </>
        ) : (
          <p className="empty">{busy ? "Drawing the circuit from the datasheet facts…" : "The generated circuit appears here: supply, pull-ups, address strap."}</p>
        )}
      </div>
      <div className="break" aria-label="Break it">
        {MUTATIONS.map((m) => {
          const off = m.id === "flip-strap" && noStrap;
          return (
            <button key={m.id} type="button" disabled={off} className={`break-btn ${active === m.id ? "on" : ""}`} title={m.hint} onClick={() => onBreak(m.id)}>
              <span className="break-label">
                <kbd>{m.key}</kbd>
                {m.label}
              </span>
              <small>{off ? "no address pin on this part" : outcome && run?.mutate === m.id ? outcome : m.note}</small>
            </button>
          );
        })}
      </div>
    </Panel>
  );
}

/** "proven against datasheet in simulation, 2026-12-03" without the link the API puts in the middle. */
const storedVerdict = (source: KitSource | null | undefined) => (source?.verdict ? source.verdict.replace(/ https?:\/\/\S+/, "") : null);

export function RunPanel({ run, error, date, stored, starting, attributionKit }: { run: KitRun | null; error: string | null; date: string; stored: KitSource | null; starting: boolean; attributionKit?: Pick<KitRun, "mpn" | "provenance"> | null }) {
  const lamp = lamps(run);
  const trace = run?.trace ?? [];
  const ref = useStickToEnd(trace.length);
  const done = run?.status === "done";
  const failed = !!error || run?.proven === false;
  const lastNack = failed && trace.length > 0 && !trace[trace.length - 1].ack;
  const notStarted = done && trace.length === 0;
  const kept = storedVerdict(stored);
  const detail = (key: (typeof GATES)[number]["key"], fallback: string) => {
    if (lamp[key] === "skipped") return "not run";
    if (key === "compile" && lamp[key] === "pass") return compileDetail(stored?.built_at ?? null);
    return run?.gate[key].detail || fallback;
  };
  return (
    <Panel title="Run" note={run ? (run.status === "running" ? run.stage : run.proven ? "proven" : "not proven") : starting ? "debit at CREEM, then the run" : "the paid part: driver on circuit"} className="run">
      <ol className="lamps">
        {GATES.map((gate, index) => (
          <Fragment key={gate.key}>
            {index === 0 || GATES[index - 1].group !== gate.group ? <li className="lamp-group">{gate.group === "static" ? "Static checks · nothing runs" : "The run · what the credit pays for"}</li> : null}
            <li className={`lamp lamp-${lamp[gate.key]}`}>
              <span className="lamp-light" aria-hidden />
              <span className="lamp-text">
                <b>
                  {index + 1}. {gate.label}
                </b>
                <small>{detail(gate.key, gate.sub)}</small>
              </span>
            </li>
          </Fragment>
        ))}
        <li className="lamp-text"><ProviderAttribution provenance={attributionKit?.provenance} part={attributionKit?.mpn} /></li>
      </ol>
      <div className="trace">
        <h3 className="trace-title">
          <span>Bus trace</span>
          <small>simulated I2C · {trace.length ? `sketch calls ${hexAddress(trace[0].address)}` : "W write · R read"}</small>
        </h3>
        <div className="trace-lines" ref={ref}>
          {trace.length === 0 ? <span className="trace-idle">{notStarted ? "run not started: nothing went onto the bus" : run ? "waiting for first contact" : starting ? "debit first, then the run" : "the I2C transactions of the run appear here"}</span> : null}
          {trace.map((line, index) => (
            <div key={index} className={`trace-line ${line.ack ? "" : lastNack && index === trace.length - 1 ? "nack last" : "nack"}`}>
              <code>{traceText(line)}</code>
              {line.note ? <small>{line.note}</small> : null}
            </div>
          ))}
        </div>
      </div>
      <div className={`result ${failed ? "result-fail" : run?.proven === true ? "result-pass" : ""}`}>
        {error ? (
          <>
            <strong className="badge">{BADGE_UNPROVEN}</strong>
            <p className="result-why">Could not run: {error}</p>
          </>
        ) : run?.proven === true ? (
          <>
            <strong className="badge">{BADGE_PROVEN}</strong>
            <p className="result-sub">{PROVEN_SUB}</p>
            {readingLabel(run) ? <p className="result-reading">{readingLabel(run)}</p> : null}
            {run.examples?.basis && run.examples.basis !== "datasheet examples" ? <p className="result-level">evidence: {run.examples.basis}</p> : null}
            <p className="result-level">
              what ran: {proofLevelText(run.proof_level)} · {run.date ?? date}
            </p>
          </>
        ) : run?.proven === false ? (
          <>
            <strong className="badge">{BADGE_UNPROVEN}</strong>
            <p className="result-sub">{run.ledger.reversed ? UNPROVEN_SUB : run.ledger.debit_tx ? "credit return not confirmed yet" : "no charge reported"}</p>
            <p className="result-why" title={run.reason ?? undefined}>
              {run.reason ?? "The gate failed; the API gave no reason."}
            </p>
            <p className="result-level">what ran: {proofLevelText(run.proof_level)}</p>
          </>
        ) : (
          <>
            <label>Verdict</label>
            <p className="result-idle">
              {starting || run?.status === "running" ? "Run in progress. Waiting for the simulation verdict…"
                : kept ? `Stored kit: driver ${kept}${stored?.examples ? ` (${stored.examples.passed} of ${stored.examples.total} datasheet examples)` : ""}. Run it to check the driver on this circuit.`
                : "Run the kit to see the simulation verdict."}
            </p>
          </>
        )}
        <p className="result-limits">{NOT_PROVEN_LINE}</p>
      </div>
    </Panel>
  );
}

/** "−100 cr (EUR 9.50)": the credits large, the euros beside them. */
const Amount = ({ sign, credits, euros }: { sign: "−" | "+"; credits: number | null; euros: number | null }) =>
  credits === null || euros === null ? (
    <b>—</b>
  ) : (
    <b className="amount" aria-label={moneyText(sign, credits, euros)}>
      {sign}
      {credits} cr <small>({eur(euros)})</small>
    </b>
  );

const TxId = ({ id }: { id: string | null | undefined }) => (shortTx(id) ? <code className="tx" title={id ?? undefined}>CREEM tx {shortTx(id)}</code> : null);

export function LedgerPanel({
  run,
  rows,
  session,
  balance,
  payment,
  mock,
  hasKey,
  starting,
  onMockPay,
}: {
  /** The debit request is on its way to CREEM. */
  starting: boolean;
  run: KitRun | null;
  rows: LedgerRow[];
  /** Ids of the runs started in this browser session. */
  session: readonly string[];
  balance: number | null;
  payment: PaymentRequired | null;
  mock: boolean;
  hasKey: boolean;
  onMockPay: () => void;
}) {
  const mine = rowsOfRun(rows, run);
  const debit = mine.debit ?? (mine.reverse ? debitOf(rows, mine.reverse) : null);
  // The reversal is drawn with the verdict, not before it.
  // The reversal is drawn from its ledger row only, so the card never shows money the rows and totals do not.
  const reversed = !!run && run.proven !== null && mine.reverse !== null;
  const amount = debit?.amount ?? mine.reverse?.amount ?? run?.ledger.credits ?? null;
  const euros = amount === null ? null : (debit?.amount_eur ?? eurOf(amount));
  const ours = sessionRows(rows, session);
  const sum = totals(ours);
  const lines = linkedRows(rows.filter((row) => ours.includes(row) ||
    (row.kind === "topup" && !!(row.creem_event_id || row.creem_checkout_id))))
    .filter(({ row }) => reversed || !(row.kind === "reverse" && row.item_id === run?.id));
  const funded = !!payment && payment.required !== null && balance !== null && balance >= payment.required;
  const awaitingPayment = !!payment && !funded;
  const pack = `${CREDIT_PACK.credits} credits · ${eur(CREDIT_PACK.eur)}`;
  return (
    <Panel title="CREEM ledger (test mode)" note={`pay only when it passes · ${PRICE_LINE}`} className="ledger">
      <div className={`ledger-body ${awaitingPayment ? "has-topup" : ""}`}>
        <div className="ledger-run">
          {funded ? <p className="empty" role="status">Test balance is ready. Run again to continue.</p> : payment ? (
            <div className="topup">
              <div className="topup-text">
                <b>402 · Payment required</b>
                <p>{payment.message}</p>
                {payment.checkout_url ? <p className="topup-how">Scan to pay from a phone, or open the checkout; then run again.</p> : null}
              </div>
              {payment.checkout_url ? (
                <>
                  {mock ? (
                    <button type="button" className="topup-link" onClick={onMockPay}>
                      {pack}
                      <small>mock checkout</small>
                    </button>
                  ) : (
                    <a className="topup-link" href={payment.checkout_url} target="_blank" rel="noreferrer">
                      Open CREEM checkout ↗<small>{pack} · test mode</small>
                    </a>
                  )}
                  <QrCode value={payment.checkout_url} label={`QR code of the checkout link${mock ? " (mock link)" : ""}`} />
                </>
              ) : (
                <span className="unknown">no checkout link in the answer</span>
              )}
            </div>
          ) : run && (debit || amount !== null || run.ledger.debit_tx) ? (
            <div className={`moves ${reversed ? "moves-reversed" : ""}`}>
              <div className="move move-debit">
                <label>Debit at start</label>
                <Amount sign="−" credits={amount} euros={euros} />
                <TxId id={debit?.creem_tx_id ?? run.ledger.debit_tx} />
              </div>
              <span className={`move-link ${reversed ? "linked" : ""}`} aria-hidden>
                {reversed ? "reversed by →" : "→"}
              </span>
              {reversed ? (
                <div className="move move-reverse">
                  <label>Reversal of that debit</label>
                  <Amount sign="+" credits={amount} euros={euros} />
                  <TxId id={mine.reverse?.creem_tx_id ?? run.ledger.reverse_tx} />
                  <em>{run.reason ?? mine.reverse?.reason ?? "not proven"}</em>
                </div>
              ) : run.proven === true ? (
                <div className="move move-kept">
                  <label>Proven</label>
                  <b>charge stays</b>
                </div>
              ) : run.proven === false ? (
                <div className="move move-wait">
                  <label>Not proven</label>
                  <b>{run.ledger.reversed ? "reversal recorded · ledger updating" : "reversal pending"}</b>
                </div>
              ) : (
                <div className="move move-wait">
                  <label>Gate running</label>
                  <b>stays only if proven</b>
                </div>
              )}
            </div>
          ) : starting ? (
            <div className="moves">
              <div className="move move-debit move-pending">
                <label>Debit at start</label>
                <b>CREEM…</b>
              </div>
              <span className="move-link" aria-hidden>
                →
              </span>
              <div className="move move-wait">
                <label>Then the run</label>
                <b>stays only if proven</b>
              </div>
            </div>
          ) : run ? (
            <p className="empty">No charge was made for this run.</p>
          ) : (
            <p className="empty">{mock || hasKey ? "One CREEM debit when a run starts. It is reversed when the run is not proven." : "Set a customer API key (top right) to see the balance and the ledger."}</p>
          )}
        </div>
        <ul className="ledger-rows" hidden={awaitingPayment} style={{ overflowY: "auto" }}>
          {lines.map(({ row, reverses }) => (
            <li key={row.id} className={`row-${row.kind} ${reverses ? "row-linked" : ""}`}>
              <time>{reverses ? "↳" : shortTime(row.created_at)}</time>
              <span className="row-kind">{row.kind === "reverse" ? "REVERSAL" : row.kind.toUpperCase()}</span>
              <span className="row-label">{row.label.replace(/^kit /, "").replace(/ not proven$/, "")}</span>
              <BillingReference {...row} compact />
              <b>{row.amount === 0 ? "—" : moneyText(row.kind === "debit" ? "−" : "+", row.amount, row.amount_eur ?? eurOf(row.amount))}</b>
            </li>
          ))}
          {lines.length === 0 ? <li className="row-empty">No CREEM activity to show yet.</li> : null}
        </ul>
        <dl className="totals">
          <div>
            <dt>Net charged</dt>
            <dd className="t-debit">{sum.charged}</dd>
            <small>this session</small>
          </div>
          <div>
            <dt>Returned</dt>
            <dd className="t-reverse">{sum.returned}</dd>
            <small>this session</small>
          </div>
          <div className="t-balance-box">
            <dt>Balance</dt>
            <dd key={balance ?? "none"} className="t-balance">
              {balance ?? "—"}
            </dd>
            <small>{balance === null ? "credits" : creditsAsEur(balance)}</small>
          </div>
        </dl>
      </div>
    </Panel>
  );
}
