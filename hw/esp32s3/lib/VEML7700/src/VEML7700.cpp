#include "VEML7700.h"
bool VEML7700::begin(uint8_t addr, TwoWire &w) { _a = addr; _w = &w; _w->begin(); uint16_t id; if (!readReg16(0x07, id) || (id & 0xFF) != 0x81) return false; return configure(2, 0); }
// low byte first on the wire
bool VEML7700::readReg16(uint8_t r, uint16_t &v) { _w->beginTransmission(_a); _w->write(r); if (_w->endTransmission(false) != 0) return false; uint8_t d[2]; if (!readN(d, 2)) return false; v = d[0] | (d[1] << 8); return true; }
bool VEML7700::writeReg16(uint8_t r, uint16_t v) { uint8_t d[3] = {r, (uint8_t)v, (uint8_t)(v >> 8)}; return write8(d, 3); }
bool VEML7700::configure(uint8_t g, uint8_t it) { _g = g; _it = it; bool ok = writeReg16(0x00, (uint16_t)((g << 11) | (it << 6))); delay(veml7700_it_ms(it) + 5); return ok; }
bool VEML7700::readLux(float &l) { uint16_t v; if (!readReg16(0x04, v)) return false; l = veml7700_lux(v, _g, _it); return true; }
