#pragma once
#include <Arduino.h>
#include <Wire.h>
#include "sht40_math.h"
class SHT40 {
 public:
  bool begin(uint8_t addr = 0x44, TwoWire &w = Wire);
  enum Precision : uint8_t { HIGH_P = 0xFD, MEDIUM_P = 0xF6, LOW_P = 0xE0 };
  bool read(float &tempC, float &rh, Precision p = HIGH_P);
  bool softReset();
  bool serialNumber(uint32_t &sn);
 private:
  bool write8(const uint8_t *d, size_t n) { _w->beginTransmission(_a); _w->write(d, n); return _w->endTransmission() == 0; }
  bool readN(uint8_t *d, size_t n) { if (_w->requestFrom((int)_a, (int)n) != (int)n) return false; for (size_t i = 0; i < n; i++) d[i] = _w->read(); return true; }
  bool readReg(uint8_t r, uint8_t *d, size_t n) { return write8(&r, 1) && readN(d, n); }
  TwoWire *_w = nullptr; uint8_t _a = 0;
  bool cmdRead(uint8_t c, uint32_t ms, uint16_t &a, uint16_t &b);
};
