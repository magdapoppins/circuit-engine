> **Status: NOT PROVEN: only 0 worked example(s) agreed from the datasheet; 2 are needed (compiled draft, math unproven) (compiled draft). DO NOT USE: this is an SPI part and the pipeline wrote an I2C driver.** Never run on a real board.

# DeviceX

A small Arduino library for ESP32 that reads 8-bit registers from TLE493D-P3I8 over I2C and checks each response with a CRC.

## Important: bus mismatch in the spec

The TLE493D-P3I8 spec gives the bus as **SPI** and lists **no I2C address**. This library was written for I2C, using the register-pointer protocol in the spec. Nothing in the spec confirms that TLE493D-P3I8 works over I2C. Check this against the datasheet before wiring hardware. If the device is SPI only, this library will not work with it.

The default address `0x00` is a placeholder taken from the API, not a TLE493D-P3I8 fact. `0x00` is also the I2C general call address, so an acknowledgement there does not show that TLE493D-P3I8 is present. Pass a real address to `begin()`.

## Wiring (ESP32, assuming an I2C-capable TLE493D-P3I8)

| TLE493D-P3I8 | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| VDD      | 3.3 V (spec range: 2.8 V to 5.5 V) |
| GND      | GND |

ESP32 pins are not 5 V tolerant, so use 3.3 V for the supply and any bus pull-ups. I2C needs pull-up resistors on SDA and SCL.

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX device;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    uint8_t address = 0x00;  // replace with the real address
    if (!device.begin(Wire, address)) {
        Serial.println("TLE493D-P3I8 not found");
    }
}

void loop() {
    uint16_t value;
    if (device.readRegister(0x00, value)) {
        Serial.println(value, HEX);
    }
    delay(1000);
}
```

- `begin(wire, address)` waits for power-up and checks that the address is acknowledged. It does not call `wire.begin()`, and it writes no registers.
- `readRegister(reg, value)` reads one register. It returns `false` if `begin()` has not succeeded, on a NACK, on a short read or on a CRC mismatch. `value` is changed only on success.

## Spec facts the code relies on

### Protocol

- Register pointer: write the register address byte, end the transmission, then request the data.
- Registers are 8 bits wide.
- Each read requests 2 bytes: the data byte, then its CRC byte.

### CRC

- CRC-8, polynomial `0x2F`, initial value `0x00`, final XOR `0x00`.
- It covers each data word, and one CRC byte follows the word.
- The spec does not give the bit order. The code processes bits MSB first, without reflection.
- The register map also has a `CRC` register at `0x08`, described as a communication CRC over the included registers. The library does not use it. It follows the per-word CRC rule above.

### Timings

- Power-up time is 0.075 ms. `begin()` waits 2 ms.
- Conversion time is 1 ms. The library writes no registers, so it never starts or reconfigures a measurement and adds no conversion wait.

### Registers

| Address | Name | Contents |
|---------|------|----------|
| `0x00`, `0x01` | `bx_msb`, `bx_lsb` | X field: upper 8 bits, lower 6 bits (in bits 5..0) |
| `0x02`, `0x03` | `by_msb`, `by_lsb` | Y field, same layout |
| `0x04`, `0x05` | `bz_msb`, `bz_lsb` | Z field, same layout |
| `0x06`, `0x07` | `temp_msb`, `temp_lsb` | Temperature, same layout |
| `0x08` | `CRC` | Communication CRC |
| `0x09` | `diag` | Status flags and frame counter |
| `0x0A`, `0x0B` | `mod1`, `mod2` | Mode and channel configuration |
| `0x0C` to `0x13` | `wu_*` | Wake-up thresholds and parity |
| `0x14` | `rst` | Reset flag clear and soft reset |
| `0x15` to `0x1A` | `id0` to `id5` | Chip identifier |

### Conversion

The spec defines no measurements and no conversion factors, so the library returns raw register values only. The X, Y, Z and temperature results are 14-bit two's complement values split across two registers. Separate `readRegister()` calls may return bytes from different conversion cycles.

## Datasheet facts this driver was built from

Source: https://download.mikroe.com/documents/datasheets/TLE493D-P3I8_datasheet.pdf (Rev. 1.1), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: not agreed
- Supply: 2.8 V to 5.5 V
- Conversion time: 1 ms
- Facts the runs did not agree on (not used): 48
