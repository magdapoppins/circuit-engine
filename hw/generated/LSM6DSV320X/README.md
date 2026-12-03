> **Status: NOT PROVEN: only 0 worked example(s) agreed from the datasheet; 2 are needed (compiled draft, math unproven) (compiled draft).** Never run on a real board.

# DeviceX: I2C driver for LSM6DSV320X (Arduino framework, ESP32)

The library checks that LSM6DSV320X acknowledges its I2C address and reads its 8-bit registers.

The available facts about LSM6DSV320X list no measurements, registers, commands or worked examples. For that reason there are no `read_<id>()` methods and no unit conversions, only raw register access.

## Wiring (ESP32)

| LSM6DSV320X | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| VDD      | Supply from 1.71 V to 3.6 V (for example the 3V3 pin) |
| GND      | GND |

Do not power LSM6DSV320X from 5 V. I2C needs pull-up resistors on SDA and SCL, normally to the 3.3 V supply of the bus. Check whether your board already has them.

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX device;

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);
  if (!device.begin(Wire, 0x6B)) {
    Serial.println("LSM6DSV320X not found");
  }
}

void loop() {
  uint16_t value;
  if (device.readRegister(0x00, value)) {  // 0x00 is a placeholder
    Serial.println(value, HEX);
  }
  delay(1000);
}
```

### API

- `bool begin(TwoWire &wire = Wire, uint8_t address = 0x6B)`: waits for the power-up time and checks for an acknowledge. Call `Wire.begin()` first. Returns `false` if the address is not acknowledged.
- `bool readRegister(uint8_t reg, uint16_t &value)`: reads one byte from `reg` into the low byte of `value`. Returns `false` if `begin()` has not succeeded, on a NACK, or if no byte is returned. `value` is unchanged on failure.

The example in `examples/Basic` reads register `0x00` once a second. This register number is a placeholder, not a documented register. Replace it with one that is meaningful for your use.

## Facts the code relies on

| Item | Value |
|------|-------|
| Bus | I2C |
| Addresses | `0x6B` (default), `0x6A` |
| Register width | 8 bits |
| Multi-byte order | LSB first (not used, since only single registers are read) |
| Supply | 1.71 V to 3.6 V |
| Power-up time | 40 ms (the code waits 41 ms in `begin()`) |
| Conversion time | 40 ms (not used, since there are no measurements or configuring writes) |
| Start-up writes | None |
| CRC | None |
| Registers, commands, measurements | None listed |
| Conversion formulas | None listed |

### Assumption

The facts do not name a bus protocol. The library assumes the usual register-pointer read: write the register address byte, end the transmission, then request one byte. Verify this against your hardware.

## Datasheet facts this driver was built from

Source: https://st.com/resource/en/datasheet/lsm6dsv320x.pdf (DS14623 - Rev 3 - October 2025), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: 0x6B, 0x6A
- Supply: 1.71 V to 3.6 V
- Conversion time: 40 ms
- Facts the runs did not agree on (not used): 1
