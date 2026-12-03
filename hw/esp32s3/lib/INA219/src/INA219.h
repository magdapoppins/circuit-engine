#pragma once
#include <Arduino.h>
#include <Wire.h>
#include "ina219_math.h"
class INA219 {
 public:
  bool begin(uint8_t addr = 0x40, TwoWire &w = Wire);
  bool setCalibration(float currentLsbA, float rShuntOhm);
  bool busVoltage(float &v);
  bool shuntVoltage(float &v);
  bool current(float &a);
  bool power(float &w);
  bool readReg16(uint8_t r, uint16_t &v);
  bool writeReg16(uint8_t r, uint16_t v);
 private:
  bool write8(const uint8_t *d, size_t n) { _w->beginTransmission(_a); _w->write(d, n); return _w->endTransmission() == 0; }
  bool readN(uint8_t *d, size_t n) { if (_w->requestFrom((int)_a, (int)n) != (int)n) return false; for (size_t i = 0; i < n; i++) d[i] = _w->read(); return true; }
  bool readReg(uint8_t r, uint8_t *d, size_t n) { return write8(&r, 1) && readN(d, n); }
  TwoWire *_w = nullptr; uint8_t _a = 0;
  float _lsb = 0.001f; uint16_t _cal = 0;
};
