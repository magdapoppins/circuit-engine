import { REQUIRED_FILES } from "../driver/generate";

export class ComparisonError extends Error {}

export function assertPartNumber(mpn: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._+/-]{0,59}$/.test(mpn)) throw new ComparisonError("Expected a single part number (up to 60 characters).");
}

/** Only the part name varies. In particular, do not accept a Spec to fill in defaults or measurement names. */
export function memoryPrompt(mpn: string): string {
  assertPartNumber(mpn);
  return `Write an I2C driver library for the Arduino framework on ESP32 for part ${mpn}.
Use only your own memory; do not look up the part or use tools or files. If uncertain,
commit to your best guesses in executable code. Do not ask for more information or leave placeholders.

API contract (a test harness compiles and links against this):
- Files: ${REQUIRED_FILES.join(", ")}.
- Class DeviceX with a default constructor and public bool begin(TwoWire &wire = Wire,
  uint8_t address = <your guessed default 7-bit I2C address>).
- Provide public bool read_<id>(float &value) for each measurement you believe the device supports.
  Use the English quantity name lowercased, with non-alphanumeric runs replaced by underscores
  and no leading/trailing underscores. Suffix repeated IDs with _2, _3, and so on.
  If the device has no measurements, provide bool readRegister(uint8_t reg, uint16_t &value).
- begin() does not call wire.begin() (the sketch does). Return false on NACK or a failed required write.
- Each read performs one complete measurement and conversion; return false on NACK, short read or CRC mismatch.
- Include only <Arduino.h> and <Wire.h> in the library. No String, Serial in the library, dynamic allocation
  or other libraries. Use only these TwoWire methods: beginTransmission, write(uint8_t), endTransmission(),
  requestFrom(uint8_t address, uint8_t count), available, read. Use bounded waits, not status polling.
- The sketch calls Wire.begin(), then DeviceX::begin() on an instance, and prints each measurement
  once a second with Serial. Document wiring, usage and the assumptions committed to in the code in README.md.

Output format, exactly, with nothing before, between or after the files and no markdown fences around them:
=== FILE: DeviceX.h ===
<content>
=== END FILE ===
(and so on for each of the four files)`;
}
