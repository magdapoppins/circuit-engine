import { PLANS, type BillingSnapshot } from "./BillingClient";
import { BillingReference } from "./BillingReference";
import styles from "./Billing.module.css";

const dateFormat = new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeZone: "UTC" });

function ReceiptDate({ value }: { value?: string | null }) {
  if (!value) return null;
  const date = new Date(value.includes(" ") ? `${value.replace(" ", "T")}Z` : value);
  return Number.isNaN(date.getTime()) ? null : <time dateTime={date.toISOString()}>{dateFormat.format(date)} UTC</time>;
}

export function BillingReceipt({ snapshot }: { snapshot: BillingSnapshot }) {
  return (
    <>
      <section className={styles.section} aria-labelledby="billing-subscriptions">
        <h2 id="billing-subscriptions">Test subscriptions</h2>
        {snapshot.subscriptions.length ? (
          <ul className={styles.rows}>
            {snapshot.subscriptions.map((sub) => (
              <li key={sub.id}>
                <div className={styles.line}>
                  <strong>{PLANS[sub.plan].name}</strong>
                  <span>{sub.status.replaceAll("_", " ")}</span>
                </div>
                {sub.current_period_end && <p>Current period ends <ReceiptDate value={sub.current_period_end} /></p>}
                <BillingReference creem_event_id={sub.creem_event_id} />
              </li>
            ))}
          </ul>
        ) : <p>No test subscriptions yet.</p>}
      </section>
      <section className={styles.section} aria-labelledby="billing-ledger">
        <h2 id="billing-ledger">CREEM ledger <small>Test mode</small></h2>
        {snapshot.entries.length ? (
          <ul className={styles.rows}>
            {snapshot.entries.map((entry) => (
              <li key={entry.id}>
                <div className={styles.line}>
                  <strong>{entry.kind === "topup" ? entry.label : entry.kind === "reverse" ? "Credit reversal" : "Credit debit"}</strong>
                  {entry.amount !== 0 && <span className={styles.credits}>{entry.kind === "debit" ? "−" : "+"}{entry.amount} credits</span>}
                </div>
                {entry.kind !== "topup" && entry.label && <p>{entry.label}</p>}
                {entry.kind === "reverse" && entry.reason && <p>{entry.reason}</p>}
                <p className={styles.eventMeta}><ReceiptDate value={entry.created_at} />{entry.creem_event_type && <code>{entry.creem_event_type}</code>}</p>
                <BillingReference creem_event_id={entry.creem_event_id} creem_checkout_id={entry.creem_checkout_id} creem_tx_id={entry.creem_tx_id} />
              </li>
            ))}
          </ul>
        ) : <p>No credit activity yet. A completed test purchase will appear here after CREEM sends its webhook.</p>}
      </section>
    </>
  );
}
