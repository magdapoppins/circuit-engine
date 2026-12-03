import { describe, expect, it } from "vitest";
import { baseMpn, canonicalMaker, checkListing, isMakerUrl, mentions, productName, sameMaker, sameMpn } from "@/lib/status/match";

const listing = (mpn: string, manufacturer: string | null, title = `${mpn} ${manufacturer}`) => ({ mpns: [mpn], manufacturer, title });

describe("part number matching", () => {
  it("accepts the same orderable number however it is written", () => {
    expect(sameMpn("MPU-6050", "mpu6050")).toBe(true);
    expect(sameMpn("nRF24L01+", "NRF24L01P")).toBe(true);
  });

  it("rejects sibling variants", () => {
    for (const [asked, page] of [
      ["ESP32-WROOM-32D", "ESP32-WROOM-32D (4MB) HIGH TEMP"],
      ["ESP32-WROOM-32D", "ESP32-WROOM-32D-N4"],
      ["2N7002", "2N7002L"],
      ["MPU-6050", "MPU-6050A"],
      ["CCS811B-JOPR5K", "CCS811B"],
    ]) {
      expect(checkListing(listing(page, "Maker"), asked, "Maker"), page).toMatchObject({ ok: false, why: "other part number or variant" });
    }
    expect(mentions("ESP32-WROOM-32DA datasheet", "ESP32-WROOM-32D")).toBe(false);
    expect(mentions("the MPU 6050 is", "MPU-6050")).toBe(true);
  });

  it("rejects another maker and boards that carry the part", () => {
    expect(checkListing(listing("2N7002", "UMW"), "2N7002", "Nexperia")).toMatchObject({ ok: false });
    expect(checkListing(listing("DHT11", "Olimex", "DHT11 sensor breakout board"), "DHT11", "Aosong")).toEqual({ ok: false, why: "board or kit listing" });
    expect(checkListing(listing("BMP180", "Bosch", "BMP180 Evaluation Board"), "BMP180", "Bosch")).toMatchObject({ ok: false });
    expect(checkListing(listing("BME280", null), "BME280", "Bosch")).toMatchObject({ ok: false });
  });

  it("knows one maker by its several names", () => {
    expect(sameMaker("ST", "STMicroelectronics")).toBe(true);
    expect(sameMaker("Bosch Sensortec", "BOSCH")).toBe(true);
    expect(sameMaker("Microchip Tech", "Microchip Technology Inc.")).toBe(true);
    expect(sameMaker("ams OSRAM AG", "ams")).toBe(true);
    expect(sameMaker("InvenSense", "TDK")).toBe(true);
    expect(sameMaker("Infineon", "Infineon Technologies")).toBe(true);
    expect(sameMaker("DFRobot", "TDK InvenSense")).toBe(false);
    expect(canonicalMaker("Sensirion AG")).toBe("Sensirion");
  });

  it("tells the manufacturer's site from shops and forums", () => {
    expect(isMakerUrl("https://product.tdk.com/en/search?part_no=MPU-6050", "TDK InvenSense")).toBe(true);
    expect(isMakerUrl("https://estore.st.com/en/x.html", "STMicroelectronics")).toBe(true);
    expect(isMakerUrl("https://devzone.nordicsemi.com/f/nordic-q-a/1", "Nordic")).toBe(false);
    expect(isMakerUrl("https://www.digikey.com/en/x", "Bosch")).toBe(false);
  });

  it("strips packing, not the variant", () => {
    expect(baseMpn("NRF24L01P-R")).toBe("NRF24L01P");
    expect(baseMpn("LPS27DEWOTR")).toBe("LPS27DEWO");
    expect(baseMpn("TLE493DP3I8XTMA1")).toBe("TLE493DP3I8");
    expect(baseMpn("ESP32-WROOM-32D")).toBe("ESP32-WROOM-32D");
    expect(baseMpn("TMF8829-1AM OLGA18 LF T&RDP")).toBe("TMF8829-1AM");
    expect(productName("TMF8829-1AM OLGA18 LF T&RDP")).toBe("TMF8829");
    expect(productName("STCC4-D-R3")).toBe("STCC4");
    expect(productName("ESP32-WROOM-32D")).toBeNull();
    expect(productName("MPU-6050")).toBeNull();
  });
});
