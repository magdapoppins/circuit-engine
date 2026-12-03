// Datasheet PDF -> the pages that carry facts, rendered to PNG. The text layer is used ONLY to choose pages;
// the readings themselves look at the images.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { runStage, stageSignal } from "../run-stage";
import type { ChosenPage, PageKind } from "./types";

const exec = promisify(execFile);
const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

function writeAtomically(path: string, value: string | Buffer) {
  const tmp = `${path}.${randomUUID()}.part`;
  try {
    writeFileSync(tmp, value, { mode: 0o600 });
    renameSync(tmp, path);
  } finally { rmSync(tmp, { force: true }); }
}

const pdfTool = (name: string, args: string[], maxBuffer?: number) => runStage(name, 30_000, () =>
  exec(name, args, { maxBuffer, signal: stageSignal(), killSignal: "SIGKILL" }));

export const readerRoot = (env: Record<string, string | undefined> = process.env) =>
  resolve(env.READER_OUT_ROOT || join(env.KIT_OUT_ROOT || join(process.cwd(), "out"), "reader"));

export interface Pdf {
  url: string;
  sha256: string;
  path: string;
  dir: string;
  pages: number;
}

/** Re-fetch bytes to detect revisions at the same URL; local artifacts are reused only after hashing. */
export async function downloadPdf(url: string, root = readerRoot(), fetcher: typeof fetch = fetch): Promise<Pdf> {
  const get = (target: string) => runStage("fetch datasheet PDF", 60_000, async () => {
    const response = await fetcher(target, {
      redirect: "follow",
      headers: { "user-agent": "Mozilla/5.0 (X11; Linux x86_64) datasheet-reader", accept: "application/pdf,*/*" },
      signal: stageSignal(),
    });
    if (!response.ok) throw new Error(`datasheet download answered ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  });
  let bytes = await get(url);
  // Some makers redirect the bare domain to their home page and serve the file only under www.
  const host = new URL(url).hostname;
  if (!isPdf(bytes) && !host.startsWith("www.")) bytes = await get(url.replace(`//${host}`, `//www.${host}`));
  return storePdf(url, bytes, root);
}

const isPdf = (bytes: Buffer) => bytes.subarray(0, 1024).indexOf("%PDF-") >= 0;

export async function storePdf(url: string, bytes: Buffer, root = readerRoot()): Promise<Pdf> {
  if (!isPdf(bytes)) throw new Error("the datasheet URL did not return a PDF");
  const sha256 = hash(bytes);
  const dir = join(root, "pdf", sha256);
  const path = join(dir, "datasheet.pdf");
  if (!existsSync(path)) {
    mkdirSync(dir, { recursive: true });
    writeAtomically(path, bytes);
  }
  const { stdout } = await pdfTool("pdfinfo", [path]);
  const pages = Number(/^Pages:\s+(\d+)/m.exec(stdout)?.[1] ?? 0);
  if (!pages) throw new Error("the PDF has no pages");
  return { url, sha256, path, dir, pages };
}

/** Text layer per page (index 0 = page 1). Used for choosing pages, never sent to a vision reading. */
export async function pageTexts(pdf: Pdf): Promise<string[]> {
  const cache = join(pdf.dir, `text-layout-v1-${hash(pdf.url)}.json`);
  try {
    const stored: unknown = JSON.parse(readFileSync(cache, "utf8"));
    if (Array.isArray(stored) && stored.length === pdf.pages && stored.every((page) => typeof page === "string")) return stored as string[];
  } catch { /* missing/corrupt cache: regenerate */ }
  const { stdout } = await pdfTool("pdftotext", ["-layout", pdf.path, "-"], 64 * 1024 * 1024);
  stageSignal()?.throwIfAborted();
  const texts = stdout.split("\f").slice(0, pdf.pages);
  while (texts.length < pdf.pages) texts.push("");
  writeAtomically(cache, JSON.stringify(texts));
  return texts;
}

const count = (text: string, pattern: RegExp) => (text.match(pattern) ?? []).length;

/** Score of one page for each kind of fact. Plain keyword counts on the text layer; a heading counts more than a mention. */
export function scorePage(text: string): Record<Exclude<PageKind, "front" | "other">, number> {
  const t = text.replace(/ /g, " ");
  const hexWords = count(t, /\b(?:0x[0-9A-Fa-f]{2,4}|[0-9A-F]{2,4}h)\b/g);
  const binaryWords = count(t, /\b[01]{4}[ _]?[01]{4}(?:[ _]?[01]{4}){0,2}\b/g);
  const scores = {
    address:
      6 * count(t, /(slave|device|target|serial bus|i2c|i²c|bus) address/gi) +
      4 * count(t, /\b(ADD[R]?[01]?|A[012]|ADR|SA0)\b(?=[^\n]{0,40}(GND|VDD|V\+|SDA|SCL|address))/g) +
      3 * count(t, /\b1[01]{6}\b|address(es)? (table|option|select)/gi),
    register_map:
      8 * count(t, /register (map|summary|overview|description|set)|pointer register|command (table|list|overview|set)|list of (commands|registers)|registers? mapping/gi) +
      // The summary table itself ("7.6 Register Map", "Table 8. Command overview") is the page every decode depends on.
      80 * Math.min(1, count(t, /^\s*(\d+(\.\d+)*\s+)?(register maps?|registers? (summary|overview|mapping)|command (overview|table|list)|(table|tab\.)\s*\d+[-.:\d]*\s*\.?\s*(register map|registers? (summary|overview|address map|mapping)|command overview|overview of .{0,30}commands))\b/gim)) +
      Math.min(12, hexWords / 2) +
      2 * count(t, /\b(R\/W|RW|read[- ]only|reset value|bit field|default value)\b/gi),
    formula:
      6 * count(t, /\b(formula|equation|conver(t|sion) (of|to|formula|from)|is calculated|can be calculated|calculat(e|ed|ing) (the|as)|LSB\s*=|resolution (is|of)|lsb (size|weight|equals|is))\b/gi) +
      3 * count(t, /=\s*[-(]?\s*\d[\d.]*\s*[×x*·/+]|[×x*·]\s*\d[\d.]*\s*[)/+-]|2\^?\s?1[0-9]|65535|65536|32768/g) +
      // The section that says how to turn the output word into a value ("Interpreting pressure readings", "2700 LSB/hPa").
      12 * Math.min(1, count(t, /^\s*(\d+(\.\d+)*\s+)?(interpreting .{0,30}(readings?|data)|.{0,30}(data|result) (format|conversion|calculation)|conversion of (the )?(signal|sensor) output)/gim)) +
      4 * count(t, /\bLSB\s?\/\s?(hPa|°?C|g|mg|gauss|mT|lx|dps|V|mV|A|mA|%)|\bdivide(d)? by (the )?sensitivity/gi) +
      2 * count(t, /\b(two.?s complement|sign(ed)? (bit|extended)|LSB\/|per LSB|\/LSB|µ?m?[°]?[CVA]\/LSB)\b/gi),
    examples:
      6 * count(t, /\b(example|digital output \((binary|hex)\)|temperature data format|data format|for example|e\.g\.)/gi) +
      Math.min(14, hexWords / 2 + binaryWords) +
      (hexWords + binaryWords >= 4 && /[-+−]?\d+(\.\d+)?\s*(°\s?C|lux|lx|mV|%\s?RH|hPa)/.test(t) ? 8 : 0),
    timing:
      6 * count(t, /\b(conversion time|power[- ]?up time|start[- ]?up time|measurement (duration|time)|wake[- ]?up time|t\s?conv|t\s?PU|integration time|time to first)\b/gi) +
      // Supply limits and conversion times are rows of the electrical tables.
      10 * Math.min(1, count(t, /^\s*(\d+(\.\d+)*\s+)?(electrical (characteristics|specifications)|recommended operating conditions|timing (characteristics|specifications?)|sensor performance|general specifications)\b/gim)) +
      2 * count(t, /\b(ms|µs|us)\b(?=[^\n]{0,30}(max|typ))/gi),
    application:
      8 * count(t, /typical application|application (circuit|information|example|schematic)|typical (connection|circuit|operating circuit)|reference (design|circuit)/gi) +
      4 * count(t, /\b(decoupling|bypass) capacitor|pull[- ]?up resistor|\b(100\s?nF|0\.1\s?[µμu]F|10\s?k[ΩO])/gi),
    pinout: 8 * count(t, /pin (configuration|functions?|description|assignment|out|definitions?)|pinout|terminal (functions|configuration)/gi) + 2 * count(t, /\b(SDA|SCL|GND|VDD|V\+|VS)\b/g) / 3,
  };
  // Pages of curves ("Typical Characteristics") carry axis labels, not facts a driver needs.
  if (/^\s*(\d+(\.\d+)*\s+)?typical (performance )?characteristics/im.test(t)) for (const key of Object.keys(scores) as (keyof typeof scores)[]) scores[key] *= 0.3;
  // A table of contents or revision history mentions everything and states nothing.
  const dotted = count(t, /\.{6,}\s*\d+\s*$/gm);
  const factor = dotted >= 6 ? 0 : /revision history|document history|change ?log|important notice|disclaimer/i.test(t.slice(0, 400)) ? 0.15 : 1;
  if (factor < 1) for (const key of Object.keys(scores) as (keyof typeof scores)[]) scores[key] *= factor;
  return scores;
}

export interface PageChoice {
  /** 1-based page number. */
  n: number;
  kinds: PageKind[];
  score: number;
  kind_scores?: Partial<Record<PageKind, number>>;
}

export const DEFAULT_PAGE_CAP = 12;

/**
 * The pages worth reading: for every kind of fact the best pages by text-layer score, then the strongest
 * remaining pages up to the cap. A document no longer than the cap is read whole; so is one without a text layer
 * (up to the cap, from the front).
 */
export function choosePages(texts: string[], cap = DEFAULT_PAGE_CAP, perKind = 3): PageChoice[] {
  const total = texts.length;
  const scored = texts.map((text, index) => {
    const scores = scorePage(text);
    const kinds = (Object.entries(scores) as [PageKind, number][]).filter(([, s]) => s >= 6).sort((a, b) => b[1] - a[1]).map(([k]) => k);
    return { n: index + 1, scores, kinds, score: Object.values(scores).reduce((a, b) => a + b, 0) };
  });
  const label = (page: (typeof scored)[number]): PageChoice => ({
    n: page.n,
    kinds: page.kinds.length ? page.kinds : [page.n === 1 ? "front" : "other"],
    score: Math.round(page.score),
    kind_scores: Object.fromEntries(Object.entries(page.scores).map(([kind, value]) => [kind, Math.round(value)])),
  });
  const hasText = texts.some((t) => t.trim().length > 200);
  if (total <= cap || !hasText) return scored.slice(0, cap).map(label);

  const chosen = new Set<number>([1]); // the front page: part name, revision, supply range, often the address
  const kinds = ["address", "register_map", "formula", "examples", "timing", "application", "pinout"] as const;
  for (let round = 0; round < perKind; round++) {
    for (const kind of kinds) {
      if (chosen.size >= cap) break;
      // The round-th best page of this kind; when another kind already brought it in, the kind is covered.
      const ranked = scored.filter((p) => p.scores[kind] >= 6).sort((a, b) => b.scores[kind] - a.scores[kind]);
      const page = ranked[round];
      // A register map runs over several pages; other kinds get a second page only when it is a strong one.
      if (page && (round === 0 || kind === "register_map" || page.scores[kind] >= 12)) chosen.add(page.n);
    }
  }
  // Room left under the cap goes to the pages that are strongest for any one kind.
  const peak = (page: (typeof scored)[number]) => Math.max(...Object.values(page.scores));
  for (const page of [...scored].sort((a, b) => peak(b) - peak(a))) {
    if (chosen.size >= cap) break;
    if (peak(page) >= 30) chosen.add(page.n);
  }
  return scored.filter((p) => chosen.has(p.n)).map(label);
}

/** Renders the chosen pages (about 150 dpi) and returns them with their PNG paths. */
export async function renderPages(pdf: Pdf, choices: PageChoice[], dpi = 150): Promise<ChosenPage[]> {
  const dir = join(pdf.dir, `png-${dpi}`);
  mkdirSync(dir, { recursive: true });
  const out: ChosenPage[] = [];
  for (const choice of choices) {
    const png = join(dir, `page-${String(choice.n).padStart(3, "0")}.png`);
    if (!existsSync(png)) {
      const stem = join(dir, `tmp-${choice.n}-${randomUUID()}`);
      try {
        await pdfTool("pdftoppm", ["-r", String(dpi), "-png", "-singlefile", "-f", String(choice.n), "-l", String(choice.n), pdf.path, stem]);
        stageSignal()?.throwIfAborted();
        renameSync(`${stem}.png`, png);
      } finally { rmSync(`${stem}.png`, { force: true }); }
    }
    out.push({ ...choice, png });
  }
  return out;
}

export async function datasheetPages(url: string, options: { cap?: number; root?: string; dpi?: number } = {}): Promise<{ pdf: Pdf; pages: ChosenPage[] }> {
  const pdf = await downloadPdf(url, options.root);
  const texts = await pageTexts(pdf);
  const pages = await renderPages(pdf, choosePages(texts, options.cap ?? DEFAULT_PAGE_CAP), options.dpi ?? 150);
  return { pdf, pages };
}
