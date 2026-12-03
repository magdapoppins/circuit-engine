> **Status: PROVEN in simulation only: proven against datasheet https://sensirion.com/resource/datasheet/STCC4 in simulation, 2026-12-03.** Never run on a real board.

# DeviceX

Arduino (ESP32) I2C library for STCC4. It reads CO2 concentration, temperature and relative humidity, and verifies the CRC of these data words.

## Wiring (ESP32)

| STCC4 | ESP32 |
|----------|-------|
| SDA      | GPIO21 |
| SCL      | GPIO22 |
| VDD      | Supply within 2.7 V to 5.5 V (for example 3V3) |
| GND      | GND |

I2C lines need pull-up resistors. Keep them pulled to a level that is safe for the ESP32 (3.3 V).

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX sensor;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    if (!sensor.begin(Wire, 0x64)) {
        Serial.println("STCC4 not found");
    }
}

void loop() {
    float co2;
    if (sensor.read_co2_concentration(co2)) {
        Serial.println(co2);
    }
    delay(1000);
}
```

Each `read_...()` call triggers its own single-shot measurement and blocks for a little over 500 ms. Reading all three values takes about 1.5 s, so the example, which aims for one round per second, actually prints each value about every 1.5 s.

All read methods return `false` on a NACK, a short read or a CRC mismatch. `value` is left unchanged in that case.

The library assumes STCC4 is idle (not in continuous measurement or sleep mode). It does not send stop or wake-up commands. If the device may have been left in one of those modes by other code, power-cycle it first.

## Spec facts the code relies on

- **Addresses:** 0x64 (default) or 0x65.
- **Protocol:** command based. Command bytes are sent MSB first.
- **Power-up time:** 10 ms. `begin()` waits 11 ms.
- **Start writes:** none.

| Command | Code | Response | Max duration | Library wait |
|---------|------|----------|--------------|--------------|
| measure_single_shot | 0x219D | none | 500 ms | 501 ms |
| read_measurement | 0xEC05 | 12 bytes | 1 ms | 2 ms |

- **Response layout:** data words are MSB first, each followed by a CRC byte. All 12 bytes are read. The library checks the CRCs of the three words at offsets 0, 3 and 6. The spec defines no measurement in bytes 9 to 11, so they are ignored.
- **CRC:** 8 bit, polynomial 0x31, initial value 0xFF, final XOR 0x00, computed over each data word.
- **Conversion time:** 1 ms, covered by the command waits above.

| Value | Byte offset | Field | Conversion |
|-------|-------------|-------|------------|
| CO2 (ppm) | 0 | unsigned 16 bit | raw |
| Temperature (C) | 3 | unsigned 16 bit | raw * 175 / 65535 - 45 |
| Relative humidity (%RH) | 6 | unsigned 16 bit | raw * 125 / 65535 - 6 |

Worked examples: 0x01F4 gives 500 ppm, 0x6666 gives about 25 C, 0x72B0 gives about 50 %RH.

## Datasheet facts this driver was built from

Source: https://sensirion.com/resource/datasheet/STCC4 (Version 1 – June 2025), read 2026-12-03.
Each fact was extracted at least twice and kept only when two runs agreed.

- I2C address: 0x64, 0x65
- Supply: 2.7 V to 5.5 V
- Conversion time: 1 ms
- co2_concentration [ppm]: command 0xEC05, 2 byte(s), bits 15..0, value = raw * 1 / 1 + 0
- temperature [C]: command 0xEC05, 2 byte(s), bits 15..0, value = raw * 175 / 65535 + -45
- relative_humidity [%RH]: command 0xEC05, 2 byte(s), bits 15..0, value = raw * 125 / 65535 + -6
- Datasheet example: co2_concentration raw 0x01F4 = 500 ppm
- Datasheet example: relative_humidity raw 0x72B0 = 50 %RH
- Datasheet example: temperature raw 0x6666 = 25 C
- Facts the runs did not agree on (not used): 5
