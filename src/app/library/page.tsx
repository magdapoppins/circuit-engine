import { LibraryCatalogue } from "@/components/firstack/LibraryCatalogue";
import { LibraryKeyForm } from "@/components/firstack/LibraryKeyForm";
import { LibraryRequestBox } from "@/components/firstack/LibraryRequestBox";
import { categoriesOf, isPartStatus } from "@/lib/library/filter";
import { listParts, PRICE } from "@/lib/library/read";

export const dynamic = "force-dynamic";

// /library?q=&status=&category= : every part FirstAck knows, one row per part.
export default async function LibraryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const params = await searchParams;
  const one = (key: string) => (Array.isArray(params[key]) ? params[key][0] : params[key]) ?? "";
  const parts = listParts();
  const status = one("status");
  return (
    <>
      <h1>Library</h1>
      <p className="fa-note">
        Every part CIRCUIT ENGINE has a kit or a recorded run for. Proven means firmware and wiring agree with the datasheet in simulation: simulated bus, driver compiled for ESP32 (PlatformIO); the same source runs natively against a sensor model built from the same datasheet reading. You pay only when it passes.
      </p>
      <LibraryKeyForm />
      <LibraryCatalogue parts={parts} categories={categoriesOf(parts)} initial={{ q: one("q"), status: isPartStatus(status) ? status : "", category: one("category") }} />
      <LibraryRequestBox known={parts.map((part) => part.mpn)} price={PRICE.kit} />
    </>
  );
}
