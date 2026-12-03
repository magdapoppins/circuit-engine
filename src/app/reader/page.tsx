import type { Metadata } from "next";
import { ReaderWall } from "@/components/firstack/ReaderWall";
import { recordedRuns } from "./recordedRuns";

export const metadata: Metadata = {
  title: "Datasheet reading wall · CIRCUIT ENGINE",
  description: "Replay four recorded datasheet readings from Verda Inference.",
};

export default async function ReaderPage({ searchParams }: { searchParams: Promise<{ part?: string | string[] }> }) {
  const { part } = await searchParams;
  const selected = typeof part === "string" ? part.toUpperCase() : undefined;
  return <ReaderWall runs={recordedRuns} initialPart={recordedRuns.find((run) => run.part === selected)?.part ?? recordedRuns[0].part} />;
}
