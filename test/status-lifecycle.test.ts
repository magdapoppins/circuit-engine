// Fixtures are short, rewritten excerpts of the shapes seen on 2026-12-03.
import { describe, expect, it } from "vitest";
import { manufacturerStatement, mapTerm, noticeStatement } from "@/lib/status/lifecycle";

const page = (url: string, title: string, content: string) => ({ url, title, content });

describe("manufacturer statements", () => {
  const nordic = page(
    "https://www.nordicsemi.com/Products/nRF24-series",
    "nRF24 Series - Nordic Semiconductor",
    "# nRF24 Series Not recommended for new designs\n\nThe nRF24L ICs.\n\n### nRF52 Series SoCs\n\nRecommended for new designs",
  );

  it("applies a family page to the family's parts only", () => {
    expect(manufacturerStatement(nordic, "NRF24L01P-R")?.value).toBe("nrnd");
    expect(manufacturerStatement(nordic, "NRF52840-QIAA-R")).toBeNull();
  });

  it("reads a status field, a badge and a sentence on the part's own page", () => {
    const tdk = page("https://product.tdk.com/info?part_no=MPU-9250", "MPU-9250 : Detailed Information", "## MPU-9250\n\n| Product Status | - Obsolete - Recommended Alternate Part No. : ICM-20948 |");
    expect(manufacturerStatement(tdk, "MPU-9250")?.value).toBe("obsolete");
    const st = page("https://estore.st.com/en/lis2dh12tr-cpn.html", "LIS2DH12TR", "# LIS2DH12TR\n\nActive\n\nBuy now");
    expect(manufacturerStatement(st, "LIS2DH12TR")?.value).toBe("active");
    const note = page("https://invensense.tdk.com/mpu-6050", "MPU-6050 | TDK", "Note: The MPU-6050 is marked as EOL and is not recommended for new designs.");
    expect(manufacturerStatement(note, "MPU-6050")?.value).toBe("obsolete");
  });

  it("reads the row of the exact number in an ordering table", () => {
    const ams = page("https://ams-osram.com/p/tmf8829", "ams TMF8829-1AM sensor", "| TMF8829-1A | reel | Obsolete |\n| TMF8829-1AM | reel | Full production |");
    expect(manufacturerStatement(ams, "TMF8829-1AM")?.value).toBe("active");
  });

  it("ignores statuses of other products", () => {
    const ti = page("https://www.ti.com/product/TMP117", "TMP117 data sheet", "[TMP116](https://x) [OBSOLETE](https://y) older part\nTMP119 replaces the obsolete TMP117 predecessor.");
    expect(manufacturerStatement(ti, "TMP117")).toBeNull();
    const other = page("https://www.infineon.com/part/TLE493D-P2B6", "TLE493D-P2B6", "Product Status: discontinued");
    expect(manufacturerStatement(other, "TLE493DP3I8XTMA1")).toBeNull();
  });
});

describe("end-of-life notices", () => {
  const tdk = page("https://mm.digikey.com/PCN-000614.pdf", "RTF Template", "PCN-000614\nEOL NOTIFICATION\nSUBJECT EOL notice for devices listed here\nPRODUCTS AFFECTED\nMPU-6000\nMPU-6050\nLAST TIME BUY Jan 31, 2024");

  it("counts a number listed among the products that end", () => {
    expect(noticeStatement(tdk, "MPU-6050")?.value).toBe("obsolete");
    expect(noticeStatement(tdk, "MPU-6500")).toBeNull();
  });

  it("does not count a recommended replacement", () => {
    const ti = page("https://mm.digikey.com/PCN20231113000.3.pdf", "Introduction", "PDN# 20231113000.3\nChange Type: Product Discontinuance - End Of Life\nDEVICES BEING\nDISCONTINUED\nRECOMMENDED REPLACEMENT\nHPA00900AIDCNR INA219AIDCNR Yes\nINA138NA/250G4 INA138NA/3K Yes");
    expect(noticeStatement(ti, "INA219AIDCNR")).toBeNull();
    expect(noticeStatement(ti, "INA138NA/250G4")?.value).toBe("obsolete");
  });

  it("does not count the end of a firmware option", () => {
    const esp = page(
      "https://documentation.espressif.com/en/PCN20250602_Discontinuation_of_Default_Flashing_Espressif_Common_AT_Firmware_on_ESP32_Series_Modules.html",
      "",
      "PCN Discontinuation of Default Flashing Espressif Common AT Firmware\nESP32-WROOM-32E ESP32-WROOM-32E-N4 ESP32U012\nESP32-WROOM-32E-N4",
    );
    expect(noticeStatement(esp, "ESP32-WROOM-32E-N4")).toBeNull();
    expect(manufacturerStatement(esp, "ESP32-WROOM-32E-N4")).toBeNull();
  });

  it("maps status terms, and leaves the shop's own discontinuation alone", () => {
    expect(mapTerm("Not For New Designs")).toBe("nrnd");
    expect(mapTerm("Last Time Buy")).toBe("last_time_buy");
    expect(mapTerm("Active and preferred")).toBe("active");
    expect(mapTerm("Full production")).toBe("active");
    expect(mapTerm("Discontinued at Digi-Key")).toBeNull();
    expect(mapTerm("Extended")).toBeNull();
  });
});
