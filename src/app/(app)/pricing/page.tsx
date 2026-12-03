import type { Metadata } from "next";
import { BillingPage } from "@/components/firstack/BillingPage";

export const metadata: Metadata = { title: "Pricing | CIRCUIT ENGINE" };

export default function PricingPage() {
  return <BillingPage mode="pricing" />;
}
