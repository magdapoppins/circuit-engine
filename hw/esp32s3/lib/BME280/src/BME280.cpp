#include "BME280.h"
bool BME280::begin(uint8_t addr, TwoWire &w) { _a = addr; _w = &w; _w->begin(); uint8_t id; if (!readReg(0xD0, &id, 1) || id != 0x60) return false;
  uint8_t rst[2] = {0xE0, 0xB6}; write8(rst, 2); delay(3);
  uint8_t a[26], b[7]; if (!readReg(0x88, a, 26) || !readReg(0xE1, b, 7)) return false; bme280_parse_calib(a, b, _m.c);
  uint8_t h[2] = {0xF2, 0x01}, m[2] = {0xF4, 0x27}; return write8(h, 2) && write8(m, 2); }  // ctrl_hum first, effective after ctrl_meas
bool BME280::read(float &t, float &p, float &h) { uint8_t d[8]; if (!readReg(0xF7, d, 8)) return false;
  int32_t ap = ((int32_t)d[0] << 12) | (d[1] << 4) | (d[2] >> 4), at = ((int32_t)d[3] << 12) | (d[4] << 4) | (d[5] >> 4), ah = (d[6] << 8) | d[7];
  t = _m.BME280_compensate_T_int32(at) / 100.0f; p = _m.BME280_compensate_P_int64(ap) / 25600.0f; h = _m.bme280_compensate_H_int32(ah) / 1024.0f; return true; }
