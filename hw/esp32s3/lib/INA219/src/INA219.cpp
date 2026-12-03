#include "INA219.h"
bool INA219::begin(uint8_t addr, TwoWire &w) { _a = addr; _w = &w; _w->begin(); return writeReg16(0x00, 0x399F) && setCalibration(0.0001f, 0.1f); }
bool INA219::readReg16(uint8_t r, uint16_t &v) { uint8_t d[2]; if (!readReg(r, d, 2)) return false; v = (d[0] << 8) | d[1]; return true; }
bool INA219::writeReg16(uint8_t r, uint16_t v) { uint8_t d[3] = {r, (uint8_t)(v >> 8), (uint8_t)v}; return write8(d, 3); }
bool INA219::setCalibration(float lsb, float r) { _lsb = lsb; _cal = ina219_calibration(lsb, r); return writeReg16(0x05, _cal); }
bool INA219::shuntVoltage(float &v) { uint16_t x; if (!readReg16(0x01, x)) return false; v = ina219_shunt_v(x); return true; }
bool INA219::busVoltage(float &v) { uint16_t x; if (!readReg16(0x02, x)) return false; v = ina219_bus_v(x); return true; }
bool INA219::current(float &a) { uint16_t x; if (!writeReg16(0x05, _cal) || !readReg16(0x04, x)) return false; a = ina219_current_a(x, _lsb); return true; }
bool INA219::power(float &w) { uint16_t x; if (!writeReg16(0x05, _cal) || !readReg16(0x03, x)) return false; w = ina219_power_w(x, _lsb); return true; }
