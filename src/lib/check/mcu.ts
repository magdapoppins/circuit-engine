// The ESP32 modules the check knows. Each row says where it comes from. Anything else: "cannot judge".
// Pin name -> GPIO follows KiCad's stock RF_Module symbols ("IO6", "IO21/TXD", "RXD0/IO3", "SENSOR_VP").

export interface McuModule {
  id: string;
  /** Matches the netlist component's library symbol, value or MPN field. */
  match: RegExp;
  label: string;
  /** Module supply pin names and the recommended supply range. */
  supply_pins: string[];
  supply: { min_v: number; max_v: number; source: string };
  /** GPIOs sampled at reset, with what the level decides. */
  strapping: Record<number, string>;
  strapping_source: string;
  /** What a bare Wire.begin() opens in Arduino-ESP32 for this chip. */
  arduino: { variant: string; sda: number; scl: number; source: string };
  /** The PlatformIO board the firmware is built for. */
  pio_board: string;
  /** Pin names that are a GPIO without saying so. */
  named_gpio: Record<string, number>;
}

const ARDUINO = (variant: string) => `https://github.com/espressif/arduino-esp32/blob/master/variants/${variant}/pins_arduino.h`;

export const MODULES: McuModule[] = [
  {
    id: "esp32-c3-wroom-02",
    match: /ESP32-?C3-?WROOM-?02/i,
    label: "ESP32-C3-WROOM-02",
    supply_pins: ["3V3"],
    supply: { min_v: 3.0, max_v: 3.6, source: "https://www.espressif.com/sites/default/files/documentation/esp32-c3-wroom-02_datasheet_en.pdf" },
    strapping: {
      2: "GPIO2 is a strapping pin (must be high at reset for a normal boot)",
      8: "GPIO8 is a strapping pin (selects download-boot behaviour and ROM messages at reset)",
      9: "GPIO9 is a strapping pin (low at reset enters the download boot mode)",
    },
    strapping_source: "https://www.espressif.com/sites/default/files/documentation/esp32-c3-wroom-02_datasheet_en.pdf",
    arduino: { variant: "esp32c3", sda: 8, scl: 9, source: ARDUINO("esp32c3") },
    pio_board: "esp32-c3-devkitm-1",
    named_gpio: {},
  },
  {
    id: "esp32-s3-wroom-1",
    match: /ESP32-?S3-?WROOM-?1/i,
    label: "ESP32-S3-WROOM-1",
    supply_pins: ["3V3"],
    supply: { min_v: 3.0, max_v: 3.6, source: "https://www.espressif.com/sites/default/files/documentation/esp32-s3-wroom-1_wroom-1u_datasheet_en.pdf" },
    strapping: {
      0: "GPIO0 is a strapping pin (low at reset enters the download boot mode)",
      3: "GPIO3 is a strapping pin (selects the JTAG signal source at reset)",
      45: "GPIO45 is a strapping pin (selects the flash supply voltage at reset)",
      46: "GPIO46 is a strapping pin (boot mode and ROM messages at reset)",
    },
    strapping_source: "https://www.espressif.com/sites/default/files/documentation/esp32-s3-wroom-1_wroom-1u_datasheet_en.pdf",
    arduino: { variant: "esp32s3", sda: 8, scl: 9, source: ARDUINO("esp32s3") },
    pio_board: "esp32-s3-devkitc-1",
    named_gpio: { RXD0: 44, TXD0: 43 },
  },
  {
    id: "esp32-wroom-32",
    match: /ESP32-?WROOM-?32/i,
    label: "ESP32-WROOM-32",
    supply_pins: ["VDD", "3V3"],
    supply: { min_v: 3.0, max_v: 3.6, source: "https://www.espressif.com/sites/default/files/documentation/esp32-wroom-32e_esp32-wroom-32ue_datasheet_en.pdf" },
    strapping: {
      0: "GPIO0 is a strapping pin (low at reset enters the download boot mode)",
      2: "GPIO2 is a strapping pin (must be low or floating to enter the download boot mode)",
      5: "GPIO5 is a strapping pin (SDIO slave timing at reset)",
      12: "GPIO12 (MTDI) is a strapping pin (selects the flash supply voltage at reset; high can stop the module from booting)",
      15: "GPIO15 (MTDO) is a strapping pin (ROM messages and SDIO timing at reset)",
    },
    strapping_source: "https://www.espressif.com/sites/default/files/documentation/esp32-wroom-32e_esp32-wroom-32ue_datasheet_en.pdf",
    arduino: { variant: "esp32", sda: 21, scl: 22, source: ARDUINO("esp32") },
    pio_board: "esp32dev",
    named_gpio: { SENSOR_VP: 36, SENSOR_VN: 39 },
  },
];

/** ESP32 I/O pins are not 5 V tolerant: the supply maximum is also the most a bus line may be pulled up to. */
export const IO_MAX_V = 3.6;

export const SUPPORTED_MODULES = MODULES.map((module) => module.label);

export function moduleFor(...names: string[]): McuModule | null {
  for (const candidate of MODULES) if (names.some((name) => candidate.match.test(name))) return candidate;
  return null;
}

/** Looks like an Espressif part at all (to say "an ESP32 we do not know" instead of "no MCU"). */
export const looksLikeEsp32 = (...names: string[]) => names.some((name) => /ESP32|ESP8266/i.test(name));

/** "IO6" -> 6, "IO21/TXD" -> 21, "RXD0/IO3" -> 3, "GPIO4" -> 4, "SENSOR_VP" -> 36 (per module); otherwise null. */
export function gpioOf(module: McuModule, pinName: string): number | null {
  const match = /(?:^|[^A-Z0-9])(?:GP)?IO(\d+)(?![0-9])/i.exec(pinName);
  if (match) return Number(match[1]);
  return pinName in module.named_gpio ? module.named_gpio[pinName] : null;
}
