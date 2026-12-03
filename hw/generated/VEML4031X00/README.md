> **Status: NOT PROVEN: only 0 worked example(s) agreed from the datasheet; 2 are needed (compiled draft, math unproven) (compiled draft).** Never run on a real board.

# DeviceX

A small Arduino library for ESP32 that talks to VEML4031X00 over I2C. It checks that the device is present, turns the sensor on and reads its 8-bit registers. It does not convert readings to physical units, because the available VEML4031X00 facts define no measurements or conversions.

## Wiring (ESP32)

| VEML4031X00 | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| VDD      | Supply of 2.5 V to 3.6 V (for example the 3V3 pin) |
| GND      | GND |

I2C needs pull-up resistors on SDA and SCL. Add them if your board does not have them.

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    if (!sensor.begin()) {          // or sensor.begin(Wire, 0x10)
        Serial.println("VEML4031X00 not found");
    }
}

void loop() {
    uint16_t low, high;
    if (sensor.readRegister(0x10, low) && sensor.readRegister(0x11, high)) {
        Serial.println((high << 8) | low);
    }
    delay(1000);
}
```

### API

- `bool begin(TwoWire &wire = Wire, uint8_t address = 0x29)`: call `wire.begin()` first. Returns `false` if the address is not acknowledged or the start-up write fails.
- `bool readRegister(uint8_t reg, uint16_t &value)`: reads one 8-bit register into the low byte of `value`. Returns `false` on a bus error, or if `begin()` has not succeeded.

The example in `examples/Basic` prints the raw ALS and IR data words once a second.

## VEML4031X00 facts the code relies on

### Addresses

The listed I2C addresses are `0x29` (library default) and `0x10`.

### Protocol

- Register pointer protocol with 8-bit registers.
- Read: send the register address, end the transmission, then request 1 byte.
- Write: send the register address followed by the data byte.
- Multi-byte values are stored least significant byte first.
- No CRC.

### Registers

| Address | Name | Access | Reset |
|---------|------|--------|-------|
| 0x00 | ALS_CONF_0 | RW | 0x01 |
| 0x01 | ALS_CONF_1 | RW | 0x80 |
| 0x04, 0x05 | ALS_THDH_L, ALS_THDH_H | RW | 0x00 |
| 0x06, 0x07 | ALS_THDL_L, ALS_THDL_H | RW | 0x00 |
| 0x10, 0x11 | ALS_DATA_L, ALS_DATA_H | R | 0x00 |
| 0x12, 0x13 | IR_DATA_L, IR_DATA_H | R | 0x00 |
| 0x14, 0x15 | VEML4031X00_ID_L, VEML4031X00_ID_H | R | 0x01, 0x00 |
| 0x16, 0x17 | INT_FLAG | R | 0x00 |

The description of VEML4031X00_ID_H gives `0x00` for a device at address `0x29` and `0x10` for a device at address `0x10`. The library does not check the ID.

### Start-up

`begin()` writes `0x00` to ALS_CONF_0 (`0x00`). This is the reset value `0x01` with bit 0 (ALS_ON_0) cleared, which turns the sensor on. The other fields keep their reset values: integration time 3.125 ms, auto mode, trigger off, interrupt disabled.

ALS_CONF_1 is not written, because it is not part of the specified start-up sequence. Its reset value `0x80` has ALS_ON_1 (bit 7) set to shutdown, and the description of ALS_CAL (bit 0) says it must be set to 1 when power on is ready. The library has no public register write method. If your hardware does not produce data, check these two bits first.

### Timing

- Power-up time: 0 ms.
- Conversion time: 3.125 ms. `begin()` waits 5 ms (rounded up, plus 1 ms) after the start-up write.
- The library does not poll status or ready bits.
- The two bytes of a data word are read in separate transactions, so they are not guaranteed to come from the same conversion.

### Conversion

None is defined. Register values are returned raw.

## Datasheet facts this driver was built from

Source: https://vishay.com/docs/80348/veml4031x00.pdf (Rev. 1.2, 08-May-2025), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: 0x29, 0x10
- Supply: 2.5 V to 3.6 V
- Conversion time: 3.125 ms
- Facts the runs did not agree on (not used): 5
