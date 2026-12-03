import Link from "next/link";
import { notFound } from "next/navigation";
import { LibraryKeyForm } from "@/components/firstack/LibraryKeyForm";
import { LibraryPartDetail } from "@/components/firstack/LibraryPartDetail";
import { PartSpec } from "@/components/firstack/PartSpec";
import { getPart } from "@/lib/library/read";

export const dynamic = "force-dynamic";

// /library/TMP117 : the part's data sheet as FirstAck knows it. ?fact=KEY preselects a fact in the correction form;
// ?view=compact shows the side-panel form of the same component (what the board view embeds).
export default async function PartPage({ params, searchParams }: { params: Promise<{ mpn: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const { mpn } = await params;
  const query = await searchParams;
  const one = (key: string) => (Array.isArray(query[key]) ? query[key][0] : query[key]) ?? "";
  const part = getPart(mpn);
  if (!part) notFound();
  return (
    <>
      <p><Link href="/library">← Library</Link></p>
      <LibraryKeyForm />
      {one("view") === "compact" ? <PartSpec part={part} mode="compact" /> : <LibraryPartDetail part={part} initialFact={one("fact")} />}
    </>
  );
}
