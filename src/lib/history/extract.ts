export type Lifecycle = "Active" | "Preview" | "Not recommended for new designs" | "Last time buy" | "Obsolete" | "not stated";

export interface HistoryCapture {
  acquired_at: string;
  lifecycle: Lifecycle;
  datasheet_rev: string | null;
  /** Internal evidence only. Do not serve archived page excerpts to customers. */
  evidence: string | null;
}

const status = "not recommended for new (?:design-ins|designs?)|last[ -]time[ -]buy|end[ -]of[ -]life(?:time)?|discontinued|obsolete|production active|active|preview|nrnd|ltb|eol";
const revision = "(?:rev(?:ision)?(?:\\.\\s*|\\s+)[A-Z0-9]{1,6}(?:[.-][A-Z0-9]{1,6})*|\\d{4}-\\d{2}-\\d{2}|(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\\.?\\s+\\d{1,2},?\\s+\\d{4})";

function lifecycle(label: string): Lifecycle {
  if (/^(nrnd|not recommended)/i.test(label)) return "Not recommended for new designs";
  if (/^(ltb|last)/i.test(label)) return "Last time buy";
  if (/^(obsolete|discontinued|eol|end)/i.test(label)) return "Obsolete";
  if (/active$/i.test(label)) return "Active";
  return "Preview";
}

/** Read only explicit statuses attached to the part, or a status field in its product heading. */
export function extractCapture(mpn: string, acquired_at: string, title: string, content: string): HistoryCapture {
  const part = mpn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ownPart = `(?<![\\w-])${part}(?![\\w-])`;
  const belongs = new RegExp(ownPart, "i");
  const text = `${title}\n${content}`.replace(/[^\S\n]+/g, " ");
  const heading = text.slice(0, 1000);
  const partPatterns = [
    new RegExp(`${ownPart}\\s*[([]\\s*(${status})\\s*[)\\]]`, "gi"),
    new RegExp(`${ownPart}\\s+(?:is\\s+|was\\s+|[-–—:]\\s*)(${status})(?![\\w-])`, "gi"),
    new RegExp(`\\b(eol|obsolete|discontinued|end[ -]of[ -]life)\\s+${ownPart}`, "gi"),
  ];
  const claims = partPatterns.flatMap((pattern) => [...heading.matchAll(pattern)])
    .map((match) => ({ status: lifecycle(match[1]), quote: match[0] }));
  if (belongs.test(heading)) {
    const field = new RegExp(`\\b(?:product (?:status|lifecycle)|lifecycle status|lifecycle|status\\s*:)\\s*[:|]?\\s*(${status})(?![\\w-])`, "gi");
    for (const match of heading.matchAll(field)) claims.push({ status: lifecycle(match[1]), quote: match[0] });
    const tiMarket = new RegExp(`${ownPart}\\s+(This product has been released to the market and is available for purchase)`, "i").exec(heading);
    if (tiMarket) claims.push({ status: "Active", quote: tiMarket[1] });
    // ST orderable table: the exact part, or its tape-and-reel suffix, followed by an explicit label and definition.
    const st = new RegExp(`(?<![\\w-])${part}(?:TR)?\\s+(Active)\\s+[“\"]?Product is in volume production\\b`, "gi");
    for (const match of text.matchAll(st)) claims.push({ status: "Active", quote: match[0] });
  }
  const claim = new Set(claims.map((match) => match.status)).size === 1 ? claims[0] : undefined;
  // Avoid document lists for other parts, generic revision dates and revision-like filename fragments.
  const docPatterns = [
    new RegExp(`${ownPart}[^\\n]{0,80}?data\\s*sheet[^\\n]{0,35}?\\b(${revision})\\b`, "gi"),
    new RegExp(`(?:^|\\n)\\s*(?:[-*#]\\s*)?data\\s*sheet\\s*[:|,–—-]?\\s*\\(?(${revision})\\b`, "gi"),
    new RegExp(`\\bdata\\s*sheet\\s*\\((${revision})\\)\\s*PDF\\s*\\|\\s*HTML\\b`, "gi"),
  ];
  const docs = belongs.test(heading) ? docPatterns.flatMap((pattern) => [...text.matchAll(pattern)]) : [];
  const revisions = new Set(docs.map((match) => match[1].toUpperCase().replace(/^REV(?:ISION)?\.?\s*/, "REV ")));
  return {
    acquired_at,
    lifecycle: claim ? claim.status : "not stated",
    datasheet_rev: revisions.size === 1 ? [...revisions][0] : null,
    evidence: claim ? claim.quote.trim().split(/\s+/).slice(0, 12).join(" ") : null,
  };
}
