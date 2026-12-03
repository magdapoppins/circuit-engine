#pragma once
#include <stdint.h>
// 7.8125 m degC per LSB, two's complement 16 bit
inline float tmp117_temp_c(uint16_t raw) { return (int16_t)raw * 0.0078125f; }
