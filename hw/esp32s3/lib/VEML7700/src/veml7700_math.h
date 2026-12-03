#pragma once
#include <stdint.h>
// gain codes (CONF bits 12:11): 0=x1, 1=x2, 2=x1/8, 3=x1/4 ; IT codes (bits 9:6): 0xC=25 0x8=50 0=100 1=200 2=400 3=800 ms
inline float veml7700_gain(uint8_t g) { return g == 1 ? 2.0f : g == 2 ? 0.125f : g == 3 ? 0.25f : 1.0f; }
inline int veml7700_it_ms(uint8_t c) { return c == 0xC ? 25 : c == 0x8 ? 50 : c == 1 ? 200 : c == 2 ? 400 : c == 3 ? 800 : 100; }
// datasheet table: 0.0042 lx/count at gain x2, 800 ms; scales inversely with gain and integration time
inline float veml7700_resolution(uint8_t g, uint8_t it) { return 0.0042f * (800.0f / veml7700_it_ms(it)) * (2.0f / veml7700_gain(g)); }
inline float veml7700_lux(uint16_t raw, uint8_t g, uint8_t it) { return raw * veml7700_resolution(g, it); }
