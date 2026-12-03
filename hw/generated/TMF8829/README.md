> **Status: NOT PROVEN: only 0 worked example(s) agreed from the datasheet; 2 are needed (compiled draft, math unproven) (compiled draft).** Never run on a real board.

# DeviceX

An Arduino (ESP32) I2C driver for TMF8829.

The available specification lists no registers, commands or measurements. The library therefore only:

- detects the device (`begin()`)
- reads a raw 8-bit register (`readRegister()`)

It performs no measurements or unit conversions.

## Wiring (ESP32)

| TMF8829 | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| VCC      | Supply of 2.9 V to 3.5 V (for example the 3V3 pin) |
| GND      | GND |

Do not power the device from 5 V. I2C needs pull-up resistors on SDA and SCL. Add them to the supply rail if your board does not already provide them.

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX device;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    if (!device.begin()) {          // Wire, address 0x41
        Serial.println("TMF8829 not found");
    }
}

void loop() {
    uint16_t value;
    if (device.readRegister(0x00, value)) {   // 0x00 is a placeholder
        Serial.println(value, HEX);
    }
    delay(1000);
}
```

### API

- `bool begin(TwoWire &wire = Wire, uint8_t address = 0x41)`: waits for power-up and checks that the address is acknowledged. It does not call `wire.begin()`. It returns `false` if there is no acknowledgement.
- `bool readRegister(uint8_t reg, uint16_t &value)`: reads one byte from `reg` into the low byte of `value`. It returns `false` if `begin()` has not succeeded, on a NACK, or if no byte is received. `value` is left unchanged on failure.

## Specification facts used

| Item | Value |
|------|-------|
| I2C address | 0x41 |
| Register width | 8 bits |
| Multi-byte order | LSB first (not used, since only single registers are read) |
| Supply voltage | 2.9 V to 3.5 V |
| Power-up time | 2 ms (the driver waits 3 ms in `begin()`) |
| Conversion time | 190 ms (not used, see below) |
| CRC | none |
| Start-up writes | none |
| Registers, commands, measurements | none listed |
| Conversion formulas | none listed |

## Assumptions and limitations

- The specification does not name a protocol. The driver assumes register-pointer access: it writes the register address, ends the transmission, then requests one byte.
- The driver never writes to configure the device or start a measurement, so it does not apply the 190 ms conversion time. If you add such writes, wait at least 191 ms before reading data.
- The example reads register 0x00 only to demonstrate the call. The specification does not say what that register contains, or that it exists.

## Datasheet facts this driver was built from

Source: https://look.ams-osram.com/asset/8da17612-465c-40aa-923f-32bbc82cc400/TMF8829-Time-of-flight-sensor.pdf (DS001140 • v2-00 • 2025-Nov-12), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: 0x41
- Supply: 2.9 V to 3.5 V
- Conversion time: 190 ms
- Facts the runs did not agree on (not used): 0
