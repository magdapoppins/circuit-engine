#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

class DeviceX {
public:
  DeviceX();

  // Call wire.begin() first. Returns false if the device does not acknowledge.
  bool begin(TwoWire &wire = Wire, uint8_t address = 0x5C);

  // Each call performs one one-shot measurement and blocks for about 1 s.
  bool read_pressure(float &value);     // hPa
  bool read_temperature(float &value);  // °C

private:
  bool writeRegister(uint8_t reg, uint8_t data);
  bool readRegisters(uint8_t reg, uint8_t *buffer, uint8_t count);
  bool measure(uint8_t reg, uint8_t count, int32_t &raw);

  TwoWire *_wire;
  uint8_t _address;
};

#endif

