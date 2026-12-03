import { BillingPanel } from "./BillingPanel";
import { SiteNav } from "./SiteNav";
import styles from "./Billing.module.css";

export function BillingPage({ mode }: { mode: "pricing" | "account" }) {
  const pricing = mode === "pricing";
  return (
    <div className={styles.viewport}>
      <div className={styles.receipt}>
        <SiteNav current={mode} />
        <header className={styles.header}>
          <h1>{pricing ? "Pricing" : "Account receipt"}</h1>
          <p>{pricing ? <><strong>Pay only when it passes.</strong> A check costs 20 credits and a kit costs 100 credits. If the run does not pass, we return the credits.</> : "See your balance, test subscriptions and CREEM references."}</p>
        </header>
        <BillingPanel mode={mode} />
      </div>
    </div>
  );
}
