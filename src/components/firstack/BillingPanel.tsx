"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { createBillingCheckout, fetchBillingAccount, fetchBillingPortal, observedCheckout, PLANS, type BillingCheckout, type BillingSnapshot, type Plan, type Purchase } from "./BillingClient";
import { BillingReceipt } from "./BillingReceipt";
import styles from "./Billing.module.css";

const packPrices = [{ pack: "200", eur: 19 }, { pack: "600", eur: 49 }] as const;
const choiceOf = (purchase: Purchase) => "plan" in purchase ? purchase.plan : purchase.pack;
const unavailable = (error: unknown) => error instanceof Error ? error.message : "Billing is unavailable. Try again.";

export function BillingPanel({ mode }: { mode: "pricing" | "account" }) {
  const key = useRef("");
  const request = useRef<AbortController | null>(null);
  const [snapshot, setSnapshot] = useState<BillingSnapshot | null>(null);
  const [checkout, setCheckout] = useState<BillingCheckout | null>(null);
  const [portal, setPortal] = useState<string | null>(null);
  const [watch, setWatch] = useState<{ checkout: BillingCheckout; before: BillingSnapshot } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (!watch) return;
    const controller = new AbortController();
    const accountKey = key.current;
    let next: ReturnType<typeof setTimeout>;
    const limit = setTimeout(() => {
      controller.abort();
      clearTimeout(next);
      setWatch(null);
      setStatus("Automatic refresh stopped. Refresh the receipt after you finish checkout.");
    }, 120_000);
    async function poll() {
      try {
        const latest = await fetchBillingAccount(accountKey, controller.signal);
        if (controller.signal.aborted) return;
        setSnapshot(latest);
        if (watch && observedCheckout(watch.checkout, watch.before, latest)) {
          setCheckout(null);
          setWatch(null);
          setStatus("New CREEM test activity recorded.");
          return;
        }
      } catch {
        // A temporary outage doesn't erase a valid receipt; retry until the deadline.
      }
      if (!controller.signal.aborted) next = setTimeout(poll, 3_000);
    }
    next = setTimeout(poll, 2_000);
    return () => {
      controller.abort();
      clearTimeout(limit);
      clearTimeout(next);
    };
  }, [watch]);

  async function perform<T>(label: string, load: (signal: AbortSignal) => Promise<T>, apply: (result: T) => void) {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setBusy(label);
    setStatus("");
    setError("");
    try {
      const result = await load(controller.signal);
      if (!controller.signal.aborted) apply(result);
    } catch (problem) {
      if (!controller.signal.aborted) setError(unavailable(problem));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(null);
    }
  }

  function connect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const input = event.currentTarget.querySelector("input");
    const candidate = input?.value.trim();
    if (!input || !candidate) return;
    input.value = "";
    void perform("account", (signal) => fetchBillingAccount(candidate, signal), (account) => {
      key.current = candidate;
      setSnapshot(account);
      setStatus("Account receipt loaded.");
    });
  }

  function disconnect() {
    key.current = "";
    setSnapshot(null);
    setWatch(null);
    setCheckout(null);
    setPortal(null);
    setStatus("Account key cleared.");
    setError("");
  }

  function prepare(purchase: Purchase) {
    setCheckout(null);
    void perform(choiceOf(purchase), (signal) => createBillingCheckout(key.current, purchase, signal), (link) => {
      setCheckout(link);
      setStatus("Test checkout ready. Open it in CREEM to continue.");
    });
  }

  function checkoutControl(purchase: Purchase, label: string) {
    const choice = choiceOf(purchase);
    if (checkout && choice === choiceOf(checkout.purchase)) {
      return (
        <a className={styles.action} href={checkout.url} target="_blank" rel="noopener noreferrer" onClick={() => {
          if (!snapshot || watch) return;
          setWatch({ checkout, before: snapshot });
          setStatus("Waiting for CREEM test activity. Keep this page open for updates.");
        }}>
          Open {label} in CREEM (new tab)
        </a>
      );
    }
    return (
      <button className={styles.action} type="button" disabled={!snapshot || !!busy || !!watch} onClick={() => prepare(purchase)}>
        {busy === choice ? "Preparing checkout…" : `Prepare ${label}`}
      </button>
    );
  }

  return (
    <>
      <section className={styles.section} aria-labelledby="billing-key-heading">
        <h2 id="billing-key-heading">Billing account</h2>
        {snapshot ? (
          <>
            <p className={styles.balance}><strong>{snapshot.balance}</strong> credits available</p>
            <div className={styles.actions}>
              <button className={styles.action} type="button" disabled={!!busy || !!watch} onClick={() => void perform("refresh", (signal) => fetchBillingAccount(key.current, signal), (account) => {
                setSnapshot(account);
                setStatus("Receipt refreshed.");
              })}>{busy === "refresh" ? "Refreshing…" : "Refresh receipt"}</button>
              <button className={styles.action} type="button" disabled={!!busy} onClick={disconnect}>Clear account key</button>
            </div>
          </>
        ) : (
          <form onSubmit={connect} autoComplete="off">
            <p id="billing-key-hint">Use your private CIRCUIT ENGINE account key, not the shared demo key. This page does not store it.</p>
            <label htmlFor="billing-key">Private account key</label>
            <div className={styles.keyRow}>
              <input id="billing-key" type="password" autoComplete="off" required disabled={!!busy} aria-describedby="billing-key-hint" />
              <button className={styles.action} type="submit" disabled={!!busy}>{busy === "account" ? "Loading receipt…" : "Load billing receipt"}</button>
            </div>
          </form>
        )}
        <div role="status" className={styles.message}>{status}</div>
        {error && <p role="alert" className={styles.error}>{error}</p>}
      </section>

      {mode === "pricing" ? (
        <>
          <section className={styles.section} aria-labelledby="billing-packs">
            <h2 id="billing-packs">Credit packs <small>Test mode</small></h2>
            <ul className={styles.rows}>
              {packPrices.map(({ pack, eur }) => (
                <li key={pack}>
                  <div className={styles.line}><strong>{pack} credits</strong><span>EUR {eur} once</span></div>
                  {checkoutControl({ pack }, "pack test checkout")}
                </li>
              ))}
            </ul>
          </section>
          <section className={styles.section} aria-labelledby="billing-plans">
            <h2 id="billing-plans">Monthly plans <small>Planned</small></h2>
            <p>These are planned prices and allowances. In CREEM test mode they fund one shared credit balance. No real money is charged.</p>
            <ul className={styles.rows}>
              {(Object.keys(PLANS) as Plan[]).map((plan) => {
                const { name, price_cents, checks, kits } = PLANS[plan];
                return (
                  <li key={plan}>
                    <div className={styles.line}><strong>{name}</strong><span>EUR {price_cents / 100}/month</span></div>
                    <p>{checks} checks and {kits} kits per month</p>
                    {checkoutControl({ plan }, `${name} test checkout`)}
                  </li>
                );
              })}
            </ul>
          </section>
        </>
      ) : snapshot && (
        <section className={styles.section} aria-labelledby="billing-portal">
          <h2 id="billing-portal">Manage test subscriptions</h2>
          <p>Sign in on CREEM to manage subscriptions. CIRCUIT ENGINE does not verify your email.</p>
          {portal ? (
            <a className={styles.action} href={portal} target="_blank" rel="noopener noreferrer">Open CREEM sign-in (new tab)</a>
          ) : (
            <button type="button" className={styles.action} disabled={!!busy} onClick={() => void perform("portal", (signal) => fetchBillingPortal(key.current, signal), setPortal)}>
              {busy === "portal" ? "Loading CREEM sign-in…" : "Get CREEM sign-in link"}
            </button>
          )}
        </section>
      )}
      {snapshot && <BillingReceipt snapshot={snapshot} />}
    </>
  );
}
