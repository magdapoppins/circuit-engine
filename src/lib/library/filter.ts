// Catalogue search and filters, shared by the page (in the browser) and GET /api/v1/parts.
import { PART_STATUSES, type PartStatus, type PartSummary } from "./types";

export interface PartFilter {
  /** Part number, maker, or function ("temperature", "humidity"). */
  q?: string;
  status?: PartStatus | "";
  category?: string;
}

export const isPartStatus = (value: unknown): value is PartStatus => typeof value === "string" && (PART_STATUSES as readonly string[]).includes(value);

export function filterParts<T extends PartSummary>(parts: T[], filter: PartFilter): T[] {
  const words = (filter.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  return parts.filter((part) => {
    if (filter.status && part.status !== filter.status) return false;
    if (filter.category && part.category !== filter.category) return false;
    const text = [part.mpn, part.maker ?? "", part.category, ...part.measures].join(" ").toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export const categoriesOf = (parts: PartSummary[]): string[] => [...new Set(parts.map((part) => part.category))].sort();
