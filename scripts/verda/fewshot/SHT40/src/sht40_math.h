#pragma once
#include <stdint.h>
#include <stddef.h>
// CRC-8 poly 0x31, init 0xFF, final XOR 0x00 (datasheet; example CRC(0xBEEF)=0x92)
inline uint8_t sht40_crc8(const uint8_t *d, size_t n) { uint8_t c = 0xFF; for (size_t i = 0; i < n; i++) { c ^= d[i]; for (int b = 0; b < 8; b++) c = (c & 0x80) ? (uint8_t)((c << 1) ^ 0x31) : (uint8_t)(c << 1); } return c; }
inline float sht40_temp_c(uint16_t t) { return -45.0f + 175.0f * t / 65535.0f; }
inline float sht40_rh(uint16_t r) { float h = -6.0f + 125.0f * r / 65535.0f; return h < 0 ? 0 : h > 100 ? 100 : h; }
