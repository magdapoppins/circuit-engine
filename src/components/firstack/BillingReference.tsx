import styles from "./Billing.module.css";

interface References {
  creem_event_id?: string | null;
  creem_checkout_id?: string | null;
  creem_tx_id?: string | null;
}

const shortRef = (id: string) => id.length > 23 ? `${id.slice(0, 13)}…${id.slice(-8)}` : id;

/** Only display references returned by CREEM, never a local ledger ID or a guessed provider ID. */
export function BillingReference({ creem_event_id, creem_checkout_id, creem_tx_id, compact }: References & { compact?: boolean }) {
  const refs = [
    ["CREEM event", creem_event_id],
    ["CREEM checkout", creem_checkout_id],
    ["CREEM transaction", creem_tx_id],
  ] as const;
  if (compact) {
    const id = creem_event_id ?? creem_checkout_id ?? creem_tx_id;
    return id ? <code className="row-tx" title={refs.flatMap(([label, ref]) => ref ? [`${label}: ${ref}`] : []).join("\n")}>{shortRef(id)}</code> : <span />;
  }
  if (!refs.some(([, id]) => id)) return null;
  return (
    <dl className={styles.references}>
      {refs.map(([label, id]) => id ? (
        <div key={label}>
          <dt>{label}</dt>
          <dd><code title={id}>{shortRef(id)}</code></dd>
        </div>
      ) : null)}
    </dl>
  );
}
