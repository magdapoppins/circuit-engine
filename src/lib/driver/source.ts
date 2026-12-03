// Copied from extract.ts, with Aosong added. A listed host is a provenance hint, not proof of part identity.
const MAKER_DOMAINS = [
  "sensirion.com", "bosch-sensortec.com", "ti.com", "vishay.com", "st.com", "analog.com", "microchip.com",
  "nxp.com", "infineon.com", "te.com", "ams.com", "ams-osram.com", "renesas.com", "memsic.com", "rohm.com",
  "sciosense.com", "onsemi.com", "melexis.com", "maximintegrated.com", "silabs.com", "honeywell.com",
  "murata.com", "tdk.com", "invensense.tdk.com", "broadcom.com", "diodes.com", "liteon.com", "everlight.com",
  "aosong.com",
];
const CATALOG_DOMAINS = [
  "digikey.com", "digikey.fi", "farnell.com", "mouser.com", "newark.com", "element14.com",
  "rs-online.com", "lcsc.com", "tinkered.ai", "sheetsdata.com",
];
const CODE_DOMAINS = ["github.com", "gitlab.com", "bitbucket.org", "docs.rs"];

export type SourceKind = "maker-pdf" | "named-mirror" | "generic-pdf" | "possible-html" | "catalog" | "guide" | "rejected";

type SourceAssessment = { score: number; kind: SourceKind; reason: string };

function onDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

function namesPart(metadata: string[], label: string): boolean {
  const tokens = label.toLowerCase().match(/[a-z0-9]+/g);
  if (!tokens) return false;
  const pattern = new RegExp(`(?:^|[^a-z0-9])${tokens.join("[ ._-]*")}(?=$|[^a-z0-9])`);
  return metadata.some((value) => pattern.test(value));
}

// Only recognize explicit model-to-family patterns, never a generic truncated MPN.
function sensirionFamily(mpn: string): string | undefined {
  const match = /^sht([34])[015](?:[-_].+)?$/i.exec(mpn);
  return match ? `sht${match[1]}x` : undefined;
}

/** Rank public URL/title hints without fetching or verifying any candidate. Higher scores are better. */
export function sourceCandidate(mpn: string, { url, title }: { url: string; title?: string }): SourceAssessment {
  const invalid: SourceAssessment = { score: -100, kind: "rejected", reason: "Not a valid HTTP(S) source URL." };
  let parsed: URL;
  let path: string;
  try {
    // URL alone also accepts browser repairs like `https:example.com` and backslashes.
    if (!/^https?:\/\/[^/\\\s]/i.test(url.trim()) || /[\\\r\n\t]/.test(url)) return invalid;
    parsed = new URL(url);
    if (parsed.username || parsed.password) return invalid;
    path = decodeURIComponent(parsed.pathname).toLowerCase();
  } catch {
    return invalid;
  }
  const host = parsed.hostname.replace(/\.$/, "");
  const heading = title?.toLowerCase() ?? "";
  const file = path.split("/").at(-1) ?? "";
  const pdf = file.endsWith(".pdf") || (onDomain(host, "ti.com") && /^\/lit\/(?:ds|gpn)\/[^/]/.test(path));

  if (/^(?:community|forums?|e2e|discourse)\./.test(host) || /\/(?:forums?|community|knowledge-?base|t5)(?:\/|$)/.test(path)) {
    return { score: -100, kind: "rejected", reason: "URL looks like a forum or support discussion." };
  }
  if ((!pdf && CODE_DOMAINS.some((domain) => onDomain(host, domain))) || /\.(?:c|cpp|h|hpp|rs|py|js|ts|ino)(?:\.html)?$/.test(file)) {
    return { score: -100, kind: "rejected", reason: "URL looks like a code listing or repository." };
  }
  if (/adafruit|sparkfun/.test(file) || [path, heading].some((value) =>
    /(?:^|[^a-z0-9])(?:breakout|hook[ _-]?up[ _-]+guide|user[ _-]+guide|app(?:lication)?[ _-]?note|appn|errata|evm|evaluation[ _-]+board|handbook)(?=$|[^a-z0-9])/.test(value),
  )) {
    return { score: 10, kind: "guide", reason: "URL path or title suggests a breakout guide or other documentation, not the bare part datasheet." };
  }

  const metadata = [path, heading];
  const exact = namesPart(metadata, mpn);
  const family = sensirionFamily(mpn.trim());
  const familyMatch = family !== undefined && namesPart(metadata, family);
  if (pdf) {
    const maker = MAKER_DOMAINS.some((domain) => onDomain(host, domain));
    if (maker && (exact || familyMatch)) {
      return { score: exact ? 100 : 95, kind: "maker-pdf", reason: exact
        ? "Known manufacturer host and a PDF URL whose path or title names the requested part; contents not verified."
        : "Known manufacturer host and a PDF URL whose path or title names the part family; coverage not verified." };
    }
    if (!maker && (exact || familyMatch) && metadata.some((value) => /(?:^|[^a-z0-9])data[ _-]?sheets?(?=$|[^a-z0-9])/.test(value))) {
      return { score: exact ? 80 : 75, kind: "named-mirror", reason: "PDF metadata suggests a datasheet mirror for the part or family; contents not verified." };
    }
    return { score: exact || familyMatch ? 65 : 60, kind: "generic-pdf", reason: "Looks like a PDF, but URL and title alone do not establish that it is the requested datasheet." };
  }
  if (CATALOG_DOMAINS.some((domain) => onDomain(host, domain)) || /\/(?:catalog|catalogue)(?:\/|$)/.test(path)) {
    return { score: 20, kind: "catalog", reason: "Looks like a catalog or distributor page, which may link to a datasheet." };
  }
  return { score: exact || familyMatch ? 45 : 40, kind: "possible-html", reason: "Possible web document; URL and title do not establish that it is a datasheet." };
}
