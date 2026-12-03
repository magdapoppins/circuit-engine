import type { Metadata } from "next";
import { EvidenceReport } from "@/components/firstack/EvidenceReport";

export const metadata: Metadata = {
  title: "Evidence | CIRCUIT ENGINE",
  description: "Recorded CIRCUIT ENGINE measurements, reproduction steps and limits.",
};

export default function EvidencePage() {
  return <EvidenceReport />;
}
