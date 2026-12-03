// HAND-WRITTEN wrapper around the generated DeviceX (unchanged): WHO_AM_I check with clone tolerance.
#pragma once
#include <Arduino.h>
#include <Wire.h>
#include "DeviceX.h"

class MPU6050 {
 public:
  // Call Wire.begin() first. address: 0x68 (AD0 low) or 0x69 (AD0 high).
  // true for a genuine WHO_AM_I (0x68) and for the known clone answers (0x70, 0x72, 0x98).
  bool begin(uint8_t address = 0x68, TwoWire &wire = Wire);
  bool readAccel(float &x, float &y, float &z);   // g, +/-2 g range
  bool readGyro(float &x, float &y, float &z);    // deg/s, +/-250 deg/s range
  bool readTemperature(float &celsius);           // die temperature
  uint8_t whoAmI() const { return _who; }
  bool isClone() const { return _clone; }
  // "ok", "clone detected", "no answer" or "unknown device"
  const char *status() const { return _status; }

 private:
  DeviceX _dev;
  uint8_t _who = 0;
  bool _clone = false;
  const char *_status = "no answer";
};
