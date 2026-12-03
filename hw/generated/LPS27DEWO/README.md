> **Status: NOT PROVEN: 1 of 3 datasheet examples decoded wrongly (pressure raw 0x30F58D: got 1188.36633, datasheet says 2376.7) (compiled draft).** Never run on a real board.

# DeviceX

Arduino (ESP32) I2C driver for LPS27DEWO. It reads pressure in hPa and temperature in °C using one-shot measurements.

## Wiring (ESP32)

| LPS27DEWO | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| VDD      | Supply within 1.7 V to 3.6 V (for example 3V3) |
| GND      | GND |

The I2C bus needs pull-up resistors on SDA and SCL if your board does not already provide them.

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;

void setup() {
  Serial.begin(115200);
  Wire.begin();
  if (!sensor.begin(Wire, 0x5C)) {   // or 0x5D
    Serial.println("LPS27DEWO not found");
  }
}

void loop() {
  float p, t;
  if (sensor.read_pressure(p)) Serial.println(p);
  if (sensor.read_temperature(t)) Serial.println(t);
  delay(1000);
}
```

- `begin()` does not call `Wire.begin()`. It waits for power-up and checks that the address is acknowledged.
- Each read starts its own measurement and blocks for about 1 second. Reading both values takes about 2 seconds, so the example prints each value about every 2 seconds rather than every second.
- A read returns `false` if `begin()` has not succeeded, on a NACK, or if too few bytes arrive. The spec defines no CRC.

## Spec facts the code relies on

**Address:** 0x5C (default) or 0x5D.

**Protocol:** 8-bit register pointer. The register address is written, followed by a separate read request. Multi-byte reads rely on address auto-increment, which is enabled by default (`IF_ADD_INC`, bit 0 of `CTRL_REG3` at 0x12, reset value 0x01). The driver does not change that register.

**Registers used:**

| Register | Address | Use |
|----------|---------|-----|
| CTRL_REG2 | 0x11 | Written with 0x01: reset value 0x00 with `ONESHOT` (bit 0) set |
| Pressure output | 0x28 to 0x2A | 3 bytes, signed 24-bit, first byte most significant |
| Temperature output | 0x2B to 0x2C | 2 bytes, signed 16-bit, first byte most significant |

The spec lists no start-up writes. Writing 0x01 to `CTRL_REG2` leaves all its other bits at their reset values, including `FS_MODE = 0` (mode 1, up to 1260 hPa).

**Timings:** 10 ms power-up (the driver waits 11 ms). 1000 ms conversion time (the driver waits 1001 ms after starting a measurement). Status bits are not polled.

**Conversion:**

- Pressure (hPa) = signed 24-bit value / 2700
- Temperature (°C) = signed 16-bit value / 100

## Inconsistencies in the spec

**Byte order. Check this on hardware.** Both measurement entries say `lsb_first: false`, and the driver follows them: the first byte read is the most significant. However, the spec also says `multi_byte_lsb_first: true`, and its register descriptions put bits 7:0 at the lowest address (0x28 for pressure, 0x2B for temperature). To verify, compare the readings with known room temperature and local air pressure. If they are implausible, reverse the byte assembly in `DeviceX::measure()`.

**Pressure worked examples.** The raw word 0x30F58D is listed with two results, 1188.3 hPa and 2376.7 hPa. One configuration and one conversion cannot produce both. This driver uses mode 1 and the specified divisor 2700, which gives about 1188.37 hPa and matches the first example. It therefore does **not** match the second. That value corresponds to a divisor of 1350 and may belong to full-scale mode 2, but the spec gives no conversion for that mode, and the driver does not support it.

## Datasheet facts this driver was built from

Source: https://st.com/resource/en/datasheet/lps27dewo.pdf (DS14762 - Rev 1 - August 2026), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: 0x5C, 0x5D
- Supply: 1.7 V to 3.6 V
- Conversion time: 1000 ms
- pressure [hPa]: register 0x28, 3 byte(s), bits 23..0, value = raw * 1 / 2700 + 0
- temperature [°C]: register 0x2B, 2 byte(s), bits 15..0, value = raw * 1 / 100 + 0
- Datasheet example: pressure raw 0x30F58D = 1188.3 hPa
- Datasheet example: pressure raw 0x30F58D = 2376.7 hPa
- Datasheet example: temperature raw 0x09C4 = 25 °C
- Facts the runs did not agree on (not used): 4
