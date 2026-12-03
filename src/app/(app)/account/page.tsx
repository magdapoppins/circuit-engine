import type { Metadata } from "next";
import { BillingPage } from "@/components/firstack/BillingPage";

export const metadata: Metadata = { title: "Account | CIRCUIT ENGINE" };

export default function AccountPage() {
  return <BillingPage mode="account" />;
}
