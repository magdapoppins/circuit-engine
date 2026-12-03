#include "TMP117.h"
bool TMP117::begin(uint8_t addr, TwoWire &w) { _a = addr; _w = &w; _w->begin(); delay(2); uint16_t id; return readReg16(0x0F, id) && (id & 0x0FFF) == 0x117; }
bool TMP117::readReg16(uint8_t r, uint16_t &v) { uint8_t d[2]; if (!readReg(r, d, 2)) return false; v = (d[0] << 8) | d[1]; return true; }
bool TMP117::writeReg16(uint8_t r, uint16_t v) { uint8_t d[3] = {r, (uint8_t)(v >> 8), (uint8_t)v}; return write8(d, 3); }
bool TMP117::dataReady() { uint16_t c; return readReg16(0x01, c) && (c & (1u << 13)); }
bool TMP117::readTemperature(float &t) { uint16_t v; if (!readReg16(0x00, v) || v == 0x8000) return false; t = tmp117_temp_c(v); return true; }
