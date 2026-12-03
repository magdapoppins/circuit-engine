import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export type ResolveAddresses = (hostname: string) => Promise<readonly string[]>;

export const resolveAddresses: ResolveAddresses = async (hostname) =>
  (await lookup(hostname, { all: true })).map(({ address }) => address);

const nonPublicV4 = new BlockList();
for (const [network, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 3],
] as const) nonPublicV4.addSubnet(network, bits, "ipv4");

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const nonPublicV6 = new BlockList();
for (const [network, bits] of [
  ["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20],
] as const) nonPublicV6.addSubnet(network, bits, "ipv6");

function isPublicAddress(address: string): boolean {
  const version = isIP(address);
  if (version === 4) return !nonPublicV4.check(address, "ipv4");
  return version === 6 && !address.includes("%") && globalV6.check(address, "ipv6") &&
    !nonPublicV6.check(address, "ipv6");
}

/** Preflight only: Keenable must enforce public addresses at fetch time, including on redirects. */
export async function publicMonitorUrl(input: string, resolve: ResolveAddresses): Promise<string> {
  const rejected = new Error("Monitor URL must be a public HTTPS page");
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw rejected;
  }
  const hostname = url.hostname.replace(/\.$/, "");
  if (url.protocol !== "https:" || url.username || url.password || url.port ||
    !hostname.includes(".") || isIP(hostname) ||
    /(^|\.)(localhost|local|internal|test|invalid|example|onion|lan|home\.arpa)$/.test(hostname) ||
    !hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw rejected;
  }
  let addresses: readonly string[];
  try {
    addresses = await resolve(hostname);
  } catch {
    throw rejected;
  }
  if (!addresses.length || !addresses.every(isPublicAddress)) throw rejected;
  url.hostname = hostname;
  url.hash = "";
  return url.href;
}
