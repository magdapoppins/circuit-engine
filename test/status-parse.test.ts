import { describe, expect, it } from "vitest";
import { atQuantities, parseDigiKey, parseGeneric, parseLcsc, parseTme } from "@/lib/status/parse";

const fetched = (url: string, content: string, structured = {}, title = "title") => ({ url, title, content, structured });

describe("distributor pages", () => {
  it("reads DigiKey's own fields, not the extraction", () => {
    const page = fetched(
      "https://www.digikey.com/en/products/detail/ams-osram-ag/TMF8829-1AM-OLGA18-LF-T-RDP/1",
      "| Manufacturer | [ams OSRAM AG](https://x) |\n| Manufacturer Product Number | TMF8829-1AM OLGA18 LF T&RDP |\n| Part Status Active | x |\nIn-Stock: 1,500\nAll prices are in USD\n| Quantity | Unit Price | Ext Price |\n|---|---|---|\n| 1 | $14.67000 | $14.67 |\n| 50 | $11.83640 | $1 |\n| 100 | $11.46340 | $1 |\n\n| Quantity | Unit Price | Ext Price |\n| 500 | $10.71186 | $1 |",
      { price_usd_qty1: 999 },
    );
    expect(parseDigiKey(page)).toMatchObject({
      mpns: ["TMF8829-1AM OLGA18 LF T&RDP"],
      manufacturer: "ams OSRAM AG",
      stock: 1500,
      usd_qty1: 14.67,
      usd_qty100: 11.4634,
      lifecycle: { value: "active" },
    });
  });

  it("reads LCSC's part API", () => {
    const json = { result: { productModel: "MPU-6050", brandNameEn: "TDK InvenSense", stockNumber: 1663, productCycle: "normal", productPriceList: [{ ladder: 1, usdPrice: 21.2591 }, { ladder: 100, usdPrice: 16.3965 }] } };
    const page = fetched("https://wmsc.lcsc.com/ftps/wm/product/detail?productCode=C24112", `<html><body><pre>${JSON.stringify(json)}</pre></body></html>`);
    expect(parseLcsc(page)).toMatchObject({ mpns: ["MPU-6050"], stock: 1663, usd_qty1: 21.2591, usd_qty100: 16.3965, lifecycle: null });
  });

  it("reads TME", () => {
    const page = fetched(
      "https://www.tme.eu/en/details/sht40/x",
      "Manufacturer: SENSIRION\n\nManufacturer part number:\n3.000.465\n\nTME Symbol:\nSHT40-AD1B-R2\n\n5925 in TME stock\n\nNet price for quantities from 1 pcs - 1.66 USDGross price\nNet price for quantities from 100 pcs - 1.35 USDGross",
    );
    expect(parseTme(page)).toMatchObject({ mpns: ["3.000.465", "SHT40-AD1B-R2"], manufacturer: "SENSIRION", stock: 5925, usd_qty1: 1.66, usd_qty100: 1.35 });
  });

  it("keeps an extracted value only when the page shows it", () => {
    const page = fetched("https://www.futureelectronics.com/p/1", "BME280 Bosch. Stock: 1,600 units. Status: Active", { part_number: "BME280", stock: 1600, lifecycle_status: "Active", price_usd_qty1: 1 });
    expect(parseGeneric(page, "future", "BME280")).toMatchObject({ stock: 1600, usd_qty1: null, lifecycle: { value: "active" } });
    const invented = fetched("https://www.futureelectronics.com/p/1", "BME280 Bosch. In stock soon.", { part_number: "BME280", stock: 40, lifecycle_status: "Obsolete" });
    expect(parseGeneric(invented, "future", "BME280")).toMatchObject({ stock: null, lifecycle: null });
  });

  it("prices one and a hundred from the breaks, respecting a minimum order", () => {
    expect(atQuantities([[1, 2], [10, 1.5], [250, 1]])).toEqual({ usd_qty1: 2, usd_qty100: 1.5 });
    expect(atQuantities([[100, 1.2], [500, 1]])).toEqual({ usd_qty1: null, usd_qty100: 1.2 });
  });
});
