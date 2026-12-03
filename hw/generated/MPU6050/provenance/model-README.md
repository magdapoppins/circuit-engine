# DeviceX

Arduino (ESP32) I2C driver for DEVICE_X. It wakes the device and reads acceleration (X, Y, Z), temperature and angular velocity (X, Y, Z).

## Wiring (ESP32)

| DEVICE_X | ESP32 |
|----------|-------|
| SDA | GPIO21 |
| SCL | GPIO22 |
| Supply | A supply within 2.375 V to 3.46 V (the ESP32 3V3 rail is nominally within this range) |
| GND | GND |

## Usage

```cpp
#include <Wire.h>
#include <DeviceX.h>

DeviceX device;

void setup() {
    Serial.begin(115200);
    Wire.begin();
    if (!device.begin(Wire, 0x68)) {
        Serial.println("DEVICE_X not found");
    }
}

void loop() {
    float ax;
    if (device.read_acceleration_x(ax)) {
        Serial.println(ax);
    }
    delay(1000);
}
```

- `begin()` does not call `Wire.begin()`, so the sketch must call it first.
- `begin()` returns `false` if the address is not acknowledged or the setup write fails.
- Each `read_*()` returns `false` if `begin()` has not succeeded, on a NACK, or if too few bytes arrive. In these cases the output value is not changed.
- Each method reads its own two-byte register pair, so values from separate calls may come from different samples.

See `examples/Basic/Basic.ino` for a sketch that prints every measurement once a second.

## Facts the code relies on

### Bus

- I2C address: `0x68` (default) or `0x69`.
- 8-bit registers, accessed by register pointer: write the register address, end the transmission, then request the bytes.
- Multi-byte values are most significant byte first. A two-byte read starts at the high register and returns the high byte, then the low byte.
- No CRC.

### Startup

- Power-up time: 100 ms. `begin()` waits this long before accessing the device.
- `PWR_MGMT_1` (`0x6B`) has reset value `0x40` (asleep). With mask `0x47` set to value `0x01`, `begin()` writes `0x01`. This leaves sleep mode and selects the gyro X PLL as the clock.
- Conversion time: 30 ms. `begin()` waits 31 ms after the write.
- `GYRO_CONFIG` (`0x1B`) and `ACCEL_CONFIG` (`0x1C`) are not written. The conversions below are the ones the spec gives, and `begin()` does not reset these registers. If other code has changed them, power-cycle the device.

### Measurements

All raw values are signed 16-bit.

| Measurement | Registers (high, low) | Conversion |
|-------------|-----------------------|------------|
| acceleration_x | `0x3B`, `0x3C` | raw / 16384 g |
| acceleration_y | `0x3D`, `0x3E` | raw / 16384 g |
| acceleration_z | `0x3F`, `0x40` | raw / 16384 g |
| temperature | `0x41`, `0x42` | raw / 340 + 36.53 C |
| angular_velocity_x | `0x43`, `0x44` | raw / 131 deg/s |
| angular_velocity_y | `0x45`, `0x46` | raw / 131 deg/s |
| angular_velocity_z | `0x47`, `0x48` | raw / 131 deg/s |
