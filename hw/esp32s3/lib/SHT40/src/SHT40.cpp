#include "SHT40.h"
bool SHT40::begin(uint8_t addr, TwoWire &w) { _a = addr; _w = &w; _w->begin(); delay(1); return softReset(); }
bool SHT40::softReset() { uint8_t c = 0x94; bool ok = write8(&c, 1); delay(1); return ok; }
bool SHT40::cmdRead(uint8_t c, uint32_t ms, uint16_t &a, uint16_t &b) {
  uint8_t d[6]; if (!write8(&c, 1)) return false; delay(ms); if (!readN(d, 6)) return false;
  if (sht40_crc8(d, 2) != d[2] || sht40_crc8(d + 3, 2) != d[5]) return false;
  a = (d[0] << 8) | d[1]; b = (d[3] << 8) | d[4]; return true; }
bool SHT40::read(float &t, float &h, Precision p) { uint16_t a, b; uint32_t ms = p == HIGH_P ? 10 : p == MEDIUM_P ? 5 : 2;
  if (!cmdRead(p, ms, a, b)) return false; t = sht40_temp_c(a); h = sht40_rh(b); return true; }
bool SHT40::serialNumber(uint32_t &sn) { uint16_t a, b; if (!cmdRead(0x89, 1, a, b)) return false; sn = ((uint32_t)a << 16) | b; return true; }
