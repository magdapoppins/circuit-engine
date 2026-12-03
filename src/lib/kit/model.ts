import { execFile } from "node:child_process";
import type { Spec } from "../driver/spec";

export interface DatasheetRevisionEvidence {
  read_revision: string | null;
  /** Printed ISO date, at the precision given by the document (YYYY-MM or YYYY-MM-DD). */
  read_date: string | null;
  canonical_url: string | null;
  canonical_revision: string | null;
  canonical_date: string | null;
  /** Whether the maker's canonical revision is newer than the one the kit read. */
  newer: boolean | null;
  note: string;
}

type Maker = "ti" | "sensirion";
type Revision = { revision: string | null; date: string | null };
type TextReader = (canonicalUrl: string) => Promise<string>;

const TI_PARTS = new Set(["TMP105", "TMP1075", "TMP117", "TMP118", "HDC3020", "OPT4001", "INA219"]);
const SHT4X_PARTS = new Set(["SHT40", "SHT41", "SHT45", "SHT4X"]);
const SENSIRION = "https://sensirion.com";
const MAX_PDF_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_MS = 4_000;
const TEXT_MS = 2_000;

function makerName(name: string | null): Maker | null {
  switch (name?.trim().toLowerCase()) {
    case "ti":
    case "texas instruments":
    case "texas instruments incorporated": return "ti";
    case "sensirion":
    case "sensirion ag": return "sensirion";
    default: return null;
  }
}

function canonicalUrl(maker: Maker | null, mpn: string): string | null {
  if (!mpn || mpn.length > 32 || /[^a-z0-9-]/i.test(mpn)) return null;
  const part = mpn.toUpperCase();
  if (maker === "ti" && TI_PARTS.has(part)) return `https://www.ti.com/lit/ds/symlink/${part.toLowerCase()}.pdf`;
  if (maker === "sensirion") {
    if (SHT4X_PARTS.has(part) || /^SHT40-(?:AD1[BF]|BD1B|CD1B)$/.test(part)) return `${SENSIRION}/resource/datasheet/sht4x`;
    if (part === "STCC4" || part === "SCD43") return `${SENSIRION}/resource/datasheet/${part}`;
  }
  return null;
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH = MONTHS.join("|");
const DATE = new RegExp(`^(?:(${MONTH})\\s+(?:(\\d{1,2}),?\\s+)?((?:19|20)\\d{2})|(\\d{1,2})\\s+(${MONTH})\\s+((?:19|20)\\d{2}))\\b`, "i");
const LEADING_SEPARATOR = /^\s*[–—,:;-]?\s*/;
const REVISED = /^REVISED\s*[:–—-]?\s+/i;

function printedDate(text: string | undefined): string | null {
  const match = text?.trim().match(DATE);
  if (!match) return null;
  const year = Number(match[3] ?? match[6]);
  const month = MONTHS.indexOf((match[1] ?? match[5]).toLowerCase()) + 1;
  const day = match[2] ?? match[4];
  const yearMonth = `${year}-${String(month).padStart(2, "0")}`;
  if (day === undefined) return yearMonth;
  const n = Number(day);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return n > 0 && n <= daysInMonth ? `${yearMonth}-${String(n).padStart(2, "0")}` : null;
}

// A TI literature number has a fixed document ID and an optional revision letter (e.g. SNOSD82 + D).
const TI_ID = /\b(S[A-Z]{3}[A-Z0-9]{2}\d)([A-Z])?\b/i;
const SENSIRION_VERSION = /\bVersion\s+(\d{1,4}(?:\.\d{1,4}){0,3})\b(?!\.\d)/i;

function parseRevision(maker: Maker | null, text: string | null): Revision {
  if (!text || maker === null) return { revision: null, date: null };
  // pdftotext -layout may put the date on the next line, but do not parse another page's revision history.
  const page = text.split("\f", 1)[0].replace(/\s+/g, " ");
  if (maker === "sensirion") {
    const version = SENSIRION_VERSION.exec(page);
    if (!version) return { revision: null, date: null };
    const afterVersion = page.slice(version.index + version[0].length).replace(LEADING_SEPARATOR, "");
    return { revision: version[1], date: printedDate(afterVersion) };
  }
  const id = TI_ID.exec(page);
  const afterId = (id ? page.slice(id.index + id[0].length) : page).replace(LEADING_SEPARATOR, "");
  // Use REVISED only when attached to the literature line (or all the extraction kept).
  const afterPublication = afterId.replace(DATE, "").replace(LEADING_SEPARATOR, "");
  return {
    revision: id?.[0].toUpperCase() ?? null,
    date: REVISED.test(afterPublication) ? printedDate(afterPublication.replace(REVISED, ""))
      : id ? printedDate(afterId) : null,
  };
}

function compareVersions(maker: Maker, read: Revision, canonical: Revision): number | null {
  if (!read.revision || !canonical.revision) return null;
  let order = 0;
  if (maker === "ti") {
    const a = TI_ID.exec(read.revision);
    const b = TI_ID.exec(canonical.revision);
    if (!a || !b || a[1] !== b[1]) return null;
    order = (b[2] ?? "").localeCompare(a[2] ?? "");
  } else {
    const a = read.revision.split(".").map(Number);
    const b = canonical.revision.split(".").map(Number);
    for (let i = 0; i < Math.max(a.length, b.length) && !order; i++) order = (b[i] ?? 0) - (a[i] ?? 0);
  }
  if (read.date && canonical.date) {
    // Compare only at the common precision; a month-only date is not its first day.
    const precision = Math.min(read.date.length, canonical.date.length);
    const dateOrder = canonical.date.slice(0, precision).localeCompare(read.date.slice(0, precision));
    if (dateOrder && Math.sign(dateOrder) !== Math.sign(order)) return null;
  }
  return order;
}

function sensirionMediaRedirect(from: string, location: string | null): string | null {
  if (!from.startsWith(`${SENSIRION}/resource/datasheet/`) || !location) return null;
  const target = new URL(location, from);
  // The maker's stable resource URL can redirect to a versioned PDF on its own media path.
  if (target.origin !== SENSIRION || target.username || target.password || target.search || target.hash ||
      !/^\/media\/documents\/[a-f0-9]{8}\/[a-f0-9]{8}\/[a-z0-9_.-]+\.pdf$/i.test(target.pathname)) return null;
  return target.href;
}

async function downloadPdf(url: string): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DOWNLOAD_MS);
  const init = { redirect: "manual", signal: controller.signal, headers: { Accept: "application/pdf" }, cache: "no-store" } as const;
  try {
    let response = await fetch(url, init);
    if (response.status >= 300 && response.status < 400) {
      const target = sensirionMediaRedirect(url, response.headers.get("location"));
      void response.body?.cancel().catch(() => {});
      if (!target) throw new Error("Unapproved datasheet redirect");
      response = await fetch(target, init);
    }
    if (!response.ok || !response.body) throw new Error("Datasheet unavailable");
    if (Number(response.headers.get("content-length")) > MAX_PDF_BYTES) throw new Error("Datasheet too large");

    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let length = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        length += value.byteLength;
        if (length > MAX_PDF_BYTES) throw new Error("Datasheet too large");
        chunks.push(Buffer.from(value));
      }
    } catch (error) {
      void reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    const pdf = Buffer.concat(chunks, length);
    if (pdf.toString("ascii", 0, 5) !== "%PDF-") throw new Error("Not a PDF");
    return pdf;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function readCanonicalText(url: string): Promise<string> {
  const pdf = await downloadPdf(url);
  return new Promise((resolve, reject) => {
    const child = execFile("pdftotext", ["-f", "1", "-l", "1", "-layout", "-", "-"], {
      timeout: TEXT_MS,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    // The converter may close stdin early on malformed input or when the executable is missing.
    child.stdin?.on("error", reject);
    child.stdin?.end(pdf);
  });
}

export async function datasheetRevision(
  spec: Pick<Spec, "mpn" | "manufacturer" | "datasheet_url" | "datasheet_revision">,
  readText: TextReader = readCanonicalText,
): Promise<DatasheetRevisionEvidence> {
  const maker = makerName(spec.manufacturer);
  // The kit's source URL is evidence only. Never fetch it for the canonical check.
  const url = canonicalUrl(maker, spec.mpn);
  const read = parseRevision(maker, spec.datasheet_revision);
  const evidence: DatasheetRevisionEvidence = {
    read_revision: read.revision,
    read_date: read.date,
    canonical_url: url,
    canonical_revision: null,
    canonical_date: null,
    newer: null,
    note: "Canonical revision unknown: no supported maker URL for this part.",
  };
  if (!maker || !url) return evidence;

  let canonical: Revision;
  try {
    canonical = parseRevision(maker, await readText(url));
  } catch {
    return { ...evidence, note: "Canonical revision unknown: could not read the maker PDF." };
  }
  const order = compareVersions(maker, read, canonical);
  return {
    ...evidence,
    canonical_revision: canonical.revision,
    canonical_date: canonical.date,
    newer: order !== null ? order > 0 : null,
    note: !canonical.revision ? "Canonical revision unknown: no recognized revision in the maker PDF."
      : !read.revision ? "Revision comparison unknown: the kit has no recognized read revision."
      : order === null ? "Revision comparison unknown: the document identifiers or dates do not agree."
      : order > 0 ? "The maker PDF shows a newer revision than the kit read."
      : order === 0 ? "The maker PDF shows the same revision the kit read."
      : "The maker PDF shows an older revision than the kit read.",
  };
}
