// Is this listing the part that was asked for? Manufacturer and full orderable part number must both match;
// boards that carry the part and sibling variants are rejected.

/** Upper-case alphanumerics; a "+" is written P, as in nRF24L01+ = nRF24L01P. */
export const normalize = (text: string) => text.toUpperCase().replace(/\+/g, "P").replace(/[^A-Z0-9]/g, "");

export const sameMpn = (a: string, b: string) => normalize(a) !== "" && normalize(a) === normalize(b);

/** Does the text name exactly this part (dashes and spaces optional), not a longer variant of it? */
export function mentions(text: string, mpn: string): boolean {
  const chars = normalize(mpn).split("");
  if (chars.length < 3) return false;
  const pattern = new RegExp(`(?<![A-Z0-9])${chars.join("[-_. /]?")}(?![A-Z0-9])`);
  return pattern.test(safeDecode(text).toUpperCase().replace(/\+/g, "P"));
}

export function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** The number without its packing suffix: manufacturers publish lifecycle for this, distributors sell the full one. */
export function baseMpn(mpn: string): string {
  // Some orderable numbers append the package and reel as words: "TMF8829-1AM OLGA18 LF T&RDP".
  const [first] = mpn.trim().split(/\s+/);
  const word = normalize(first).length >= 6 && /\d/.test(first) ? first : mpn.trim();
  const base = word.replace(/(-(TR|R\d?|T|REEL\d*|\d+(\.\d+)?K)|XTSA1|XTMA1|XUMA1|(?<=\d[A-Z]*)TR)$/i, "");
  return normalize(base).length >= 5 ? base : word;
}

const CHIP_FAMILIES = new Set(["ESP32", "STM32", "NRF52", "NRF53"]);

/**
 * The product name a manufacturer titles its page with, when the rest of the number only picks a variant or
 * packing (STCC4-D-R3 -> STCC4, CCS811B-JOPR5K -> CCS811B); null when the rest names something else.
 */
export function productName(mpn: string): string | null {
  const [head, ...rest] = mpn.trim().split(/\s+/)[0].split("-");
  const named = /^[A-Za-z]{2,}\d[A-Za-z0-9]*$/.test(head) && head.length >= 5 && !CHIP_FAMILIES.has(head.toUpperCase());
  return rest.length && named && rest.every((part) => /\d/.test(part) || part.length <= 2) ? head : null;
}

/** Is the name there on its own, not as the start of a dashed variant number? */
export const namesProduct = (text: string, name: string) =>
  new RegExp(`(?<![A-Z0-9])${normalize(name)}(?![-_]?[A-Z0-9])`).test(safeDecode(text).toUpperCase());

interface Maker {
  name: string;
  aliases: string[];
  domains: string[];
}

const MAKERS: Maker[] = [
  { name: "STMicroelectronics", aliases: ["ST", "STM", "STMICRO"], domains: ["st.com"] },
  { name: "Texas Instruments", aliases: ["TI"], domains: ["ti.com"] },
  { name: "TDK InvenSense", aliases: ["INVENSENSE", "TDK", "TDKINVENSENSE"], domains: ["tdk.com"] },
  { name: "Bosch Sensortec", aliases: ["BOSCH", "BOSCHSENSORTEC"], domains: ["bosch-sensortec.com"] },
  { name: "Nordic Semiconductor", aliases: ["NORDIC", "NORDICSEMI", "NORDICSEMICONDUCTOR"], domains: ["nordicsemi.com"] },
  { name: "Espressif Systems", aliases: ["ESPRESSIF"], domains: ["espressif.com"] },
  { name: "Microchip Technology", aliases: ["MICROCHIP", "MICROCHIPTECH", "ATMEL"], domains: ["microchip.com"] },
  { name: "Sensirion", aliases: [], domains: ["sensirion.com"] },
  { name: "ScioSense", aliases: [], domains: ["sciosense.com"] },
  { name: "Honeywell", aliases: ["HONEYWELLAEROSPACE", "HONEYWELLMICROELECTRONICSPRECISIONSENSORS"], domains: ["honeywell.com"] },
  { name: "Infineon Technologies", aliases: ["INFINEON"], domains: ["infineon.com"] },
  { name: "ams OSRAM", aliases: ["AMS", "OSRAM", "AMSOSRAM", "AMSOSRAMUSA"], domains: ["ams-osram.com", "ams.com"] },
  { name: "Analog Devices", aliases: ["ADI", "ANALOGDEVICES", "MAXIMINTEGRATED", "MAXIM"], domains: ["analog.com"] },
  { name: "NXP Semiconductors", aliases: ["NXP", "NXPUSA", "FREESCALE"], domains: ["nxp.com"] },
  { name: "onsemi", aliases: ["ONSEMI", "ONSEMICONDUCTOR"], domains: ["onsemi.com"] },
  { name: "Renesas Electronics", aliases: ["RENESAS"], domains: ["renesas.com"] },
  { name: "Silicon Labs", aliases: ["SILICONLABS", "SILABS"], domains: ["silabs.com"] },
  { name: "Melexis", aliases: ["MELEXISTECHNOLOGIES"], domains: ["melexis.com"] },
  { name: "Winbond Electronics", aliases: ["WINBOND"], domains: ["winbond.com"] },
];

const SUFFIX = /(INCORPORATED|CORPORATION|COMPANY|LIMITED|GMBH|CORP|INC|LTD|ASA|PLC|USA|AG|SA|NV|CO)$/;

function core(name: string): string {
  let n = normalize(name);
  for (let previous = ""; previous !== n; ) {
    previous = n;
    const cut = n.replace(SUFFIX, "");
    if (cut.length >= 2) n = cut;
    if (findMaker(n)) break;
  }
  return n;
}

function findMaker(n: string): Maker | undefined {
  return MAKERS.find((maker) => normalize(maker.name) === n || maker.aliases.includes(n));
}

/** One canonical spelling per manufacturer; an unlisted one keeps its name without the legal suffix. */
export function canonicalMaker(name: string): string {
  const c = core(name);
  const known = findMaker(c) ?? findMaker(c.replace(/(SEMICONDUCTORS?|TECHNOLOG(Y|IES)|SYSTEMS|ELECTRONICS)$/, ""));
  return known ? known.name : c;
}

export const sameMaker = (a: string, b: string) => canonicalMaker(a) === canonicalMaker(b);

export const makerDomains = (name: string) => findMaker(normalize(canonicalMaker(name)))?.domains ?? [];

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export const onDomain = (url: string, domain: string) => {
  const host = hostOf(url);
  return host === domain || host.endsWith(`.${domain}`);
};

/** Is the page on the manufacturer's own site? An unlisted maker matches a domain that is its name. */
export function isMakerUrl(url: string, maker: string): boolean {
  const host = hostOf(url);
  if (!host || /(^|\.)(devzone|community|forum|forums|e2e)\./.test(host) || /\/(forum|community|blog)s?\//i.test(url)) return false;
  const domains = makerDomains(maker);
  if (domains.length) return domains.some((domain) => onDomain(url, domain));
  const label = normalize(host.split(".").at(-2) ?? "");
  const name = canonicalMaker(maker);
  return label.length >= 4 && (label === name || name.startsWith(label));
}

const BOARD = /break-?out|eval(uation)?[ -]?(board|kit|module)|development (board|kit)|expansion board|daughter ?(board|card)|\bshield\b|sensor board|demo ?board|\bdev ?kit\b|\bgy-?\d{2,3}\b/i;

/** Boards and kits that carry the part. (A radio "module" may itself be the part, so that word alone is fine.) */
export const isBoardListing = (title: string) => BOARD.test(title);

export type ListingCheck = { ok: true } | { ok: false; why: string };

export interface Listing {
  mpns: string[];
  manufacturer: string | null;
  title: string;
}

export function checkListing(listing: Listing, mpn: string, manufacturer: string | null): ListingCheck {
  if (isBoardListing(listing.title)) return { ok: false, why: "board or kit listing" };
  if (!listing.mpns.some((candidate) => sameMpn(candidate, mpn))) return { ok: false, why: "other part number or variant" };
  if (manufacturer) {
    if (!listing.manufacturer) return { ok: false, why: "no manufacturer on the page" };
    if (!sameMaker(listing.manufacturer, manufacturer)) return { ok: false, why: `other manufacturer (${listing.manufacturer})` };
  }
  return { ok: true };
}
