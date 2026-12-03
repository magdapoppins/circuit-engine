#ifndef DEVICE_X_H
#define DEVICE_X_H

#include <Arduino.h>
#include <Wire.h>

// Minimal I2C driver for DEVICE_X.
class DeviceX {
public:
  DeviceX();

  // Does not call wire.begin(); the sketch must do that first.
  // Returns false if the device does not acknowledge its address.
  bool begin(TwoWire &wire = Wire, uint8_t address = 0x6B);

  // Reads one 8-bit register. The result is in the low byte of value.
  // Returns false on any bus error, or if begin() has not succeeded.
  // value is left unchanged on failure.
  bool readRegister(uint8_t reg, uint16_t &value);

private:
  TwoWire *_wire;
  uint8_t _address;
};

#endif
