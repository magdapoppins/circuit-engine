// An explicit registry prevents search results on distributors, forums and lookalike domains from entering history.
const makers = [
  { name: /^(texas instruments|ti)$/i, host: "ti.com", path: /^\/product\/[^/]+\/?$/i },
  { name: /^(bosch|bosch sensortec)$/i, host: "bosch-sensortec.com", path: /\/(products|all_products)\//i },
  { name: /^sensirion$/i, host: "sensirion.com", path: /^\/products\/catalog\/[^/]+\/?$/i },
  { name: /^(tdk|invensense|tdk invensense)$/i, host: "invensense.tdk.com", path: /^\/products\//i },
  { name: /^(st|stmicroelectronics)$/i, host: "st.com", path: /^\/en\/[^/]+\/[^/]+\.html$/i },
  { name: /^(ams|ams osram|ams-osram)$/i, host: "ams-osram.com", path: /^\/products\//i },
  { name: /^infineon(?: technologies)?$/i, host: "infineon.com", path: /^\/(?:part|products)\//i },
  { name: /^(analog devices|adi)$/i, host: "analog.com", path: /^\/en\/products\//i },
  { name: /^microchip(?: technology)?$/i, host: "microchip.com", path: /^\/en-us\/product\//i },
  { name: /^nxp(?: semiconductors)?$/i, host: "nxp.com", path: /^\/(?:products|part)\//i },
  { name: /^rohm$/i, host: "rohm.com", path: /^\/products\//i },
  { name: /^vishay$/i, host: "vishay.com", path: /^\/en\/product\//i },
];

// Maker aliases, historic URLs, and cases where the product URL's slug omits the MPN.
export const knownProducts: Readonly<Record<string, string>> = Object.freeze({
  TMP117: "https://www.ti.com/product/TMP117",
  BME280: "https://www.bosch-sensortec.com/products/environmental-sensors/humidity-sensors-bme280/",
  SHT40: "https://sensirion.com/products/catalog/SHT40",
  INA219: "https://www.ti.com/product/INA219",
  "MPU-6050": "https://invensense.tdk.com/products/motion-tracking/6-axis/mpu-6050/",
  BMP180: "https://www.bosch-sensortec.com/en/bst/products/all_products/bmp180",
  STCC4: "https://sensirion.com/products/catalog/STCC4",
  LSM6DSV320X: "https://www.st.com/en/mems-and-sensors/lsm6dsv320x.html",
  LPS27DEWO: "https://www.st.com/en/mems-and-sensors/lps27dewo.html",
  TMF8829: "https://ams-osram.com/products/sensor-solutions/direct-time-of-flight-sensors-dtof/ams-tmf8829-48x32-multi-zone-time-of-flight-sensor",
  "TLE493D-P3I8": "https://www.infineon.com/part/TLE493D-P3I8",
  SCD43: "https://sensirion.com/products/catalog/SCD43",
});

export function makerHost(manufacturer?: string): string | undefined {
  return makers.find((maker) => maker.name.test(manufacturer ?? "") || manufacturer?.toLowerCase() === maker.host)?.host;
}

export function makerUrl(raw: string, mpn: string, host?: string): string | null {
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return null;
    const domain = url.hostname.replace(/^www\./, "");
    const path = decodeURIComponent(url.pathname);
    const maker = makers.find((item) => item.host === domain && item.path.test(path));
    if (!maker || (host && domain !== host) || /\.(pdf|zip)$/i.test(path)) return null;
    const part = mpn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // Left boundary allows a descriptive slug but not a sibling with a longer part number.
    if (!new RegExp(`(^|[^a-z0-9])${part}(?=$|[/.]|-(?![a-z0-9]+(?:[/.]|$)))`, "i").test(path)) return null;
    url.protocol = "https:";
    url.search = "";
    url.hash = "";
    if (["ti.com", "st.com", "infineon.com", "bosch-sensortec.com"].includes(domain)) url.hostname = `www.${domain}`;
    if (domain === "ti.com") url.pathname = `/product/${mpn}`;
    return url.href;
  } catch {
    return null;
  }
}
