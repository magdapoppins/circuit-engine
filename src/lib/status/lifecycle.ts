// Reading a lifecycle statement. Distributor pages carry a status field; manufacturer pages say it in a field,
// a heading, a badge or a sentence, and sometimes only for the whole family.
import { baseMpn, mentions, namesProduct, normalize, productName, safeDecode } from "./match";
import type { LifecycleClaim } from "./types";

export type Lifecycle = LifecycleClaim["value"];
export interface Statement {
  value: Lifecycle;
  term: string;
}

const TERMS: [RegExp, Lifecycle][] = [
  [/not recommended for (new )?designs?|not for new designs?|\bnrnd\b|\bnrfnd\b/i, "nrnd"],
  [/last[ -]time[ -]buy|\bLTB\b/i, "last_time_buy"],
  [/\bobsolete\b|\bend[ -]of[ -]life\b|\bEOL\b|\bdiscontinued\b|no longer (manufactured|in production|produced)/i, "obsolete"],
  [/^(active|(in )?(full |mass |volume )?production)\b|^(active and preferred|recommended for new designs)$/i, "active"],
];

/** Map a status value (a field's content, not running text). "Discontinued at DigiKey" is about the shop only. */
export function mapTerm(term: string): Lifecycle | null {
  const text = term.trim();
  if (/discontinued at/i.test(text)) return null;
  return TERMS.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}

/** Markdown and HTML noise removed from one line. */
const bare = (line: string) =>
  line.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[*_`#>|]/g, " ").replace(/^\s*-\s+/, "").replace(/\s+/g, " ").trim();

const BADGE = /^(active|active and preferred|in production|obsolete|eol|end of life|discontinued|nrnd|not recommended for new designs|not for new designs|recommended for new designs|last time buy)( \((nrnd|eol)\))?\.?$/i;
const FIELD = /(?:product|part|life ?cycle|marketing)[ -]?(?:life ?cycle[ -]?)?(?:status|state)[\s*_]*[:|][\s*_|]*(?:-\s*)?([A-Z][A-Za-z ]{2,40})/i;
const FIELD_LABEL = /^(product|part|life ?cycle|marketing)[ -]?(status|state)?\s*:?$/i;
const RISK_PHRASE = /not recommended for new designs?|not for new designs?|\bnrnd\b|last[ -]time[ -]buy|\bobsolete\b|\bend[ -]of[ -]life\b|\bEOL\b|\bdiscontinued\b|no longer (manufactured|in production)/i;
const ABOUT_ANOTHER = /replace|alternative|instead|successor|predecessor|migrat|upgrade from|compared|unlike|if |when |policy|may be|will be notified/i;

export interface Page {
  url: string;
  title: string;
  content: string;
}

/**
 * What a page on the manufacturer's own site says about this part. Returns null unless the statement can be tied
 * to the part: its own page or datasheet, a notice that lists it, or a series heading whose series it belongs to.
 */
export function manufacturerStatement(page: Page, mpn: string): Statement | null {
  const names = [...new Set([mpn, baseMpn(mpn)])];
  const heading = `${page.title} ${safeDecode(page.url)}`;
  const product = productName(mpn);
  const about = names.some((name) => mentions(heading, name)) || (!!product && namesProduct(`${page.title} | ${safeDecode(page.url)}`, product));
  const lines = page.content.split("\n");
  const found: Statement[] = [];
  const add = (term: string) => {
    const value = mapTerm(term);
    if (value) found.push({ value, term: term.trim().replace(/\.$/, "") });
  };

  // Series or family heading: "nRF24 Series Not recommended for new designs".
  for (const line of [page.title, ...lines.filter((l) => /^#{1,3} /.test(l))]) {
    const match = bare(line).match(/([A-Za-z]{2,}[-]?\d[A-Za-z0-9-]*)[ -](?:series|family)\b(.*)$/i);
    if (!match || normalize(match[1]).length < 4 || !normalize(mpn).startsWith(normalize(match[1]))) continue;
    // The status must be said of the series itself, right after its name.
    const said = match[2].replace(/^[\s:|,–-]*((is|are) )?((now|marked as|listed as) )?/i, "");
    const risk = said.match(RISK_PHRASE);
    if (risk && risk.index === 0) add(risk[0]);
  }

  const isPdf = /\.pdf($|\?)|\/datasheet/i.test(page.url);
  const notice = isDiscontinuationNotice(page);

  if (about) {
    // A labelled field or a badge on the part's own page. The first one wins: later ones belong to other products.
    for (let i = 0; i < lines.length && !isPdf; i++) {
      const line = bare(lines[i]);
      const field = lines[i].match(FIELD)?.[1] ?? (FIELD_LABEL.test(line) ? bare(lines.slice(i + 1).find((l) => bare(l)) ?? "") : null);
      if (field && mapTerm(field)) {
        add(field.match(RISK_PHRASE)?.[0] ?? field.match(/^(active|in production|mass production)/i)?.[0] ?? field);
        break;
      }
      if (i < 120 && (BADGE.test(line) || /^active product is in volume production/i.test(line))) {
        add(line.match(/^active product is in volume production/i) ? "Active" : line.replace(/ \((nrnd|eol)\)/i, ""));
        break;
      }
    }
    // A datasheet that marks itself on its first pages.
    if (isPdf) {
      const mark = page.content.slice(0, 2500).match(/not recommended for new designs?\s*\(NRND\)|\bNRND\b|this (product|device) is (obsolete|discontinued)/i);
      if (mark && !ABOUT_ANOTHER.test(around(page.content, mark.index ?? 0))) add(mark[0]);
    }
  }

  // An ordering table: the row of exactly this number, with a cell that is nothing but a status.
  for (const line of about ? lines.filter((l) => l.startsWith("|")) : []) {
    const cells = line.split("|").map(bare).filter(Boolean);
    if (!cells.some((cell) => names.some((name) => normalize(cell) === normalize(name)))) continue;
    const status = cells.find((cell) => BADGE.test(cell) || /^(full|volume|mass) production$/i.test(cell));
    if (status) add(status);
  }

  // A sentence that names the part and says it is going away.
  if (about || notice) {
    for (const sentence of page.content.split(/(?<=[.!?])\s+|\n+/)) {
      const text = bare(sentence);
      const risk = text.match(RISK_PHRASE);
      if (!risk || text.length > 300 || ABOUT_ANOTHER.test(text) || !names.some((name) => mentions(text, name))) continue;
      add(risk[0]);
    }
  }

  const listed = noticeStatement(page, mpn);
  if (listed) found.push(listed);

  return mostSevere(found);
}

/**
 * Is the document itself an end-of-life notice about products? A change notice, a longevity policy or the end of
 * a firmware, a packing or a plating option is not.
 */
export function isDiscontinuationNotice(page: Page): boolean {
  const heading = `${page.title} ${safeDecode(page.url)}`.replace(/_/g, " ");
  if (/longevity|polic(y|ies)|firmware|software|flashing|packag|packing|label/i.test(heading)) return false;
  return (
    /\bEOL\b|\bPDN\b|end[ -]of[ -]life|obsolescence|product discontinu/i.test(heading) ||
    /\bEOL (notice|notification)\b|end[ -]of[ -]life( \(EOL\))? (notice|notification)\b|product discontinuance|\bPDN\b/i.test(page.content.slice(0, 800))
  );
}

/**
 * Is the number listed as a product that ends? Notices also list replacements, usually in the column after the
 * old number, so a number that follows another one on its line does not count anywhere in the document.
 */
function affected(content: string, mpn: string): boolean {
  let leads = false;
  for (const line of content.split("\n")) {
    if (!mentions(line, mpn)) continue;
    const words = bare(line).replace(/^[^A-Za-z0-9]+/, "").split(/[\s,;]+/);
    const first = words.findIndex((_, i) => mentions(words.slice(0, i + 1).join(" "), mpn));
    const before = words.slice(0, Math.max(first, 0));
    const partLike = before.some((word) => /(?=.*\d)(?=.*[A-Za-z])[A-Za-z0-9/+_-]{5,}/.test(word));
    if (partLike && !/^(subject|title)/i.test(words[0])) return false;
    if (first === 0 || /^(subject|title|description)/i.test(words[0])) leads = true;
  }
  return leads;
}

/** An end-of-life notice that lists the exact orderable number among the products that end. */
export function noticeStatement(page: Page, mpn: string): Statement | null {
  if (!isDiscontinuationNotice(page) || !affected(page.content, mpn)) return null;
  const eol = page.content.match(/\bend[ -]of[ -]life\b|\bEOL\b|\bdiscontinu(ed|ing|ance|ation)\b|\bobsole(te|scence)\b/i);
  return eol ? { value: "obsolete", term: eol[0] } : null;
}

const around = (text: string, index: number) => text.slice(Math.max(0, index - 120), index + 40);

export const SEVERITY: Record<Lifecycle, number> = { active: 0, nrnd: 1, last_time_buy: 2, obsolete: 3 };

export function mostSevere<T extends { value: Lifecycle }>(items: T[]): T | null {
  return items.reduce<T | null>((worst, item) => (!worst || SEVERITY[item.value] > SEVERITY[worst.value] ? item : worst), null);
}
