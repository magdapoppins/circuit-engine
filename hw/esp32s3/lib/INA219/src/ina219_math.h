#pragma once
#include <stdint.h>
inline uint16_t ina219_calibration(float current_lsb_a, float rshunt_ohm) { return (uint16_t)(0.04096f / (current_lsb_a * rshunt_ohm) + 0.01f); }  // +0.01: float trunc gave 20479 for the datasheet 20480
inline float ina219_shunt_v(uint16_t raw) { return (int16_t)raw * 10e-6f; }
inline float ina219_bus_v(uint16_t raw) { return (raw >> 3) * 4e-3f; }
inline float ina219_current_a(uint16_t raw, float lsb) { return (int16_t)raw * lsb; }
inline float ina219_power_w(uint16_t raw, float lsb) { return raw * 20.0f * lsb; }
