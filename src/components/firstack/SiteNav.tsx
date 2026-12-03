import Link from "next/link";
import styles from "./SiteNav.module.css";

export function SiteNav({ current }: { current?: "kit" | "library" | "reader" | "evidence" | "pricing" | "account" }) {
  return (
    <nav className={styles.nav} aria-label="CIRCUIT ENGINE pages">
      <Link href="/" aria-current={current === "kit" ? "page" : undefined}>Kit</Link>
      <a href="/workstation">Workstation</a>
      <Link href="/library" aria-current={current === "library" ? "page" : undefined}>Library</Link>
      <Link href="/reader" aria-current={current === "reader" ? "page" : undefined}>Reader</Link>
      <Link href="/evidence" aria-current={current === "evidence" ? "page" : undefined}>Evidence</Link>
      {(current === "pricing" || current === "account") && (
        <Link href="/pricing" aria-current={current === "pricing" ? "page" : undefined}>Pricing</Link>
      )}
      <Link href="/account" aria-current={current === "account" ? "page" : undefined}>Account</Link>
      <a href="/openapi.json">API</a>
    </nav>
  );
}
