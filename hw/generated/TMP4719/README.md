> **Status: NOT PROVEN: only 0 worked example(s) agreed from the datasheet; 2 are needed (compiled draft, math unproven) (compiled draft).** Never run on a real board.

# DeviceX

An Arduino (ESP32) I2C library for TMP4719. It reads three temperature values in degrees Celsius.

## Wiring (ESP32)

| TMP4719 | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| Supply   | 3V3 (the device accepts 1.62 V to 5.5 V) |
| GND      | GND |

The I2C lines need pull-up resistors, normally to 3V3. Check whether your board already has them.

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    if (!sensor.begin()) {          // or sensor.begin(Wire, 0x4D)
        Serial.println("TMP4719 not found");
    }
}

void loop() {
    float t;
    if (sensor.read_temperature(t)) {
        Serial.println(t);
    }
    delay(1000);
}
```

- `begin()` does not call `Wire.begin()`. It waits for the power-up time and returns false if the address is not acknowledged.
- `read_temperature()`, `read_temperature_2()` and `read_temperature_3()` return false on a bus error, or if `begin()` has not succeeded. In that case `value` is not changed.

See `examples/Basic/Basic.ino` for a complete sketch.

## Spec facts the code relies on

**Address:** 0x4D (7-bit).

**Protocol:** register pointer with 8-bit registers. The register address is written, the transmission is ended, and then one byte is requested.

**Start-up writes:** none. The CRC is also not used. The library leaves the device configuration as it is.

**Timings:**
- Power-up: 15 ms. `begin()` waits 16 ms.
- Conversion: 18.2 ms. Each read waits 20 ms before accessing the data register. Status bits are not polled.

**Registers and conversion:**

| Method | Register | Field | Format | Value in C |
|--------|----------|-------|--------|------------|
| `read_temperature` | 0x00 | bits 7:0 | signed (two's complement) | field |
| `read_temperature_2` | 0x10 | bits 7:4 | signed (two's complement) | field / 16 |
| `read_temperature_3` | 0x24 | bits 7:4 | signed (two's complement) | field / 16 |

Each method follows the spec's measurement definition and reads only the one register listed. So `read_temperature_2` and `read_temperature_3` return only the value of the 4-bit field, in the range -0.5 C to +0.4375 C. The register descriptions say these are the low bits (3:0) of 12-bit remote channel results, whose high bytes are in registers 0x01 (channel 1) and 0x23 (channel 2). This library does not combine them, so these two values are not full remote temperatures.

## Datasheet facts this driver was built from

Source: https://ti.com/lit/gpn/TMP4719 (SBOSAJ7A – OCTOBER 2025 – REVISED DECEMBER 2025), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: 0x4D
- Supply: 1.62 V to 5.5 V
- Conversion time: 18.2 ms
- temperature [C]: register 0x00, 1 byte(s), bits 7..0, value = raw * 1 / 1 + 0
- temperature [C]: register 0x10, 1 byte(s), bits 7..4, value = raw * 1 / 16 + 0
- temperature [C]: register 0x24, 1 byte(s), bits 7..4, value = raw * 1 / 16 + 0
- Facts the runs did not agree on (not used): 19
