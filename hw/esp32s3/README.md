# ESP32-S3 real-hardware demo

Generated sensor drivers (from datasheets, by our pipeline) running unchanged on a real ESP32-S3 reading a real I2C sensor.

- Board: ESP32-S3-DevKitC-1 clone, N16R8 (16 MB flash, 8 MB octal PSRAM). Use the port labelled **USB** (native USB), not UART.
- `lib/*` are the generated libraries, copied **unchanged** from branch `hack/arctic/aapo-spike-driver`, commit `e0be92d0478b69f557208d42b0a7b7d8cd5e06df`, path `spikes/driver/lib/`. Harness code is only `src/`, `platformio.ini`, `export_bin.py`.
- `lib/MPU6050` does not exist yet (to be generated). `env:mpu6050` builds a stub that prints "generated MPU6050 lib not present yet" plus the bus scan. Once the lib is dropped in, `src/main_mpu6050.cpp` uses it via `#if __has_include(<MPU6050.h>)`; its two calls (`begin()`, `readAccel(ax,ay,az)`) are a guess at the generated API and may need adjusting to the real header.

## Pins

I2C0 on **SDA = GPIO8, SCL = GPIO9** (100 kHz), set by `-DI2C_SDA_PIN/-DI2C_SCL_PIN` in `platformio.ini`.
Alternatives that are safe on N16R8: GPIO 4/5, 1/2, 15/16, 17/18. Avoid GPIO 26-37 (flash and octal PSRAM), 0 (BOOT), 3, 45, 46 (strapping), 19/20 (native USB), 43/44 (UART0).

## Wiring (all sensors share the same bus)

| Board pin | Sensor pin |
|---|---|
| 3V3 | VCC / VIN (3.3 V, not 5 V) |
| GND | GND |
| GPIO8 | SDA |
| GPIO9 | SCL |

| Env | Sensor | Address | Address pins | Pull-ups on common breakout | Output line |
|---|---|---|---|---|---|
| `sht40` | SHT40 | 0x44 | fixed | Adafruit/Sensirion breakouts: yes | `T=23.41 C  RH=41.2 %` |
| `bme280` | BME280 | 0x76 or 0x77 (both tried) | SDO low = 0x76, high = 0x77 | Adafruit: yes; bare cheap 4-pin modules: usually yes, check | `T=.. C  RH=.. %  P=.. hPa` |
| `tmp117` | TMP117 | 0x48 | ADD0: GND 0x48, V+ 0x49, SDA 0x4A, SCL 0x4B | Adafruit/SparkFun: yes | `T=23.406 C` |
| `ina219` | INA219 | 0x40 | A0,A1 to GND = 0x40 | Adafruit: no pull-ups on some revisions, add 4.7 k to 3V3 if the scan is empty | `V=.. V  I=.. mA` (default 0.1 ohm shunt) |
| `veml7700` | VEML7700 | 0x10 | fixed | Adafruit: yes | `Light=.. lx` |
| `mpu6050` | MPU6050 (GY-521) | 0x68 | AD0 low = 0x68, high = 0x69 | GY-521: pull-ups onboard | accel X/Y/Z (needs generated lib) |

If a breakout has no pull-ups, add 4.7 k from SDA and from SCL to 3V3. The ESP32 internal pull-ups (~45 k) are too weak to rely on.

The boot scan prints every address that answers; for 0x68/0x69 it also prints WHO_AM_I (reg 0x75): 0x68 = MPU6050, 0x70 = MPU6500, 0x71 = MPU9250, 0x98 or 0x72 = clone variants.
If the sensor is missing the loop prints, once a second, e.g. `STATUS: no sensor at 0x44: check wiring/pull-ups`, and retries so you can plug it in live.

## Build and flash with PlatformIO

```
pip install --user platformio
cd hw/esp32s3
pio run -e sht40 -t upload      # build + flash
pio device monitor -b 115200    # serial monitor (native USB CDC)
pio run                          # build all envs; also writes dist/<env>.factory.bin
```

First build downloads about 6 GB of toolchain (about 10 minutes); later builds take about 3 s per env.

## Flash a prebuilt image without PlatformIO (for example from a Mac)

`dist/<env>.factory.bin` is a merged image (bootloader + partitions + boot_app0 + app) to write at offset 0 (dist/ is gitignored; regenerate with `pio run`).

```
pip install esptool
esptool.py --chip esp32s3 write_flash 0x0 sht40.factory.bin     # esptool v5: `esptool --chip esp32s3 write-flash 0x0 ...`
```

Port is auto-detected; add `-p /dev/cu.usbmodem*` if needed. Then open any serial monitor at 115200 baud (`screen /dev/cu.usbmodem* 115200`).
Per-segment alternative (files from `.pio/build/<env>/`): `0x0 bootloader.bin  0x8000 partitions.bin  0xe000 boot_app0.bin  0x10000 firmware.bin`.

## Download mode if auto-reset fails

Hold **BOOT**, tap **RST**, release BOOT; the board enumerates as a USB JTAG/serial device in bootloader mode. Flash, then tap RST to run. After flashing over native USB the port can disappear and come back: reopen the monitor.

## Stage beat (10 seconds)

1. Serial monitor on the projector, numbers scrolling once per second (`T=23.41 C  RH=41.2 %`).
2. "These drivers were generated from the datasheet; nobody edited them."
3. Warm the sensor with a fingertip: the temperature (and humidity) number climbs within 2-3 s. Release: it falls.
   MPU6050: tilt the board, accel X/Y/Z change; flat it reads about Z=1 g.

## Build status and generated-lib findings

All six envs compile for S3 (arduino-espressif32 core 3.x via PlatformIO platform 9.0.0), each about 324 KB flash (about 5 % of the 6.25 MB app partition), RAM 24.7 KB. No generated lib needed a patch.
Only finding: `lib/SHT40/src/SHT40.cpp:9` triggers `-Wmisleading-indentation` (an `if` and a statement on one line). It is a warning, harmless. Not run on hardware yet: behaviour on a real sensor (timing, init order) is untested.
