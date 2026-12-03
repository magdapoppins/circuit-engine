#pragma once

#include <Arduino.h>
#include <Wire.h>

class TMP105 {
public:
  explicit TMP105(TwoWire &bus, uint8_t addr = 0x48) : _bus(bus), _addr(addr) {}

  bool setResolution12bit() {
    uint8_t cfg;
    if (!readRegister(kConfigReg, cfg)) return false;
    cfg |= kResolutionMask;
    return writeRegister(kConfigReg, cfg);
  }

  bool read(float &tempC) {
    uint8_t buf[2];
    if (!readBytes(kTempReg, buf, 2)) return false;
    int16_t raw = (int16_t)((buf[0] << 8) | buf[1]);
    raw >>= 4;
    tempC = raw * 0.0625f;
    return true;
  }

private:
  static constexpr uint8_t kTempReg = 0x00;
  static constexpr uint8_t kConfigReg = 0x01;
  static constexpr uint8_t kResolutionMask = 0x60;

  TwoWire &_bus;
  uint8_t _addr;

  bool writeRegister(uint8_t reg, uint8_t val) {
    _bus.beginTransmission(_addr);
    _bus.write(reg);
    _bus.write(val);
    return _bus.endTransmission() == 0;
  }

  bool readRegister(uint8_t reg, uint8_t &val) {
    uint8_t b;
    if (!readBytes(reg, &b, 1)) return false;
    val = b;
    return true;
  }

  bool readBytes(uint8_t reg, uint8_t *buf, size_t n) {
    _bus.beginTransmission(_addr);
    _bus.write(reg);
    if (_bus.endTransmission(false) != 0) return false;
    if (_bus.requestFrom(_addr, (uint8_t)n) != n) return false;
    for (size_t i = 0; i < n; i++) {
      buf[i] = _bus.read();
    }
    return true;
  }
};
