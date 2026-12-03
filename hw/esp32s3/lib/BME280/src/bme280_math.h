#pragma once
#include <stdint.h>
typedef int32_t BME280_S32_t; typedef uint32_t BME280_U32_t; typedef int64_t BME280_S64_t;
struct Bme280Calib { uint16_t T1; int16_t T2, T3; uint16_t P1; int16_t P2, P3, P4, P5, P6, P7, P8, P9; uint8_t H1; int16_t H2; uint8_t H3; int16_t H4, H5; int8_t H6; };
struct Bme280Math { Bme280Calib c; 
#define dig_T1 c.T1
#define dig_T2 c.T2
#define dig_T3 c.T3
#define dig_P1 c.P1
#define dig_P2 c.P2
#define dig_P3 c.P3
#define dig_P4 c.P4
#define dig_P5 c.P5
#define dig_P6 c.P6
#define dig_P7 c.P7
#define dig_P8 c.P8
#define dig_P9 c.P9
#define dig_H1 c.H1
#define dig_H2 c.H2
#define dig_H3 c.H3
#define dig_H4 c.H4
#define dig_H5 c.H5
#define dig_H6 c.H6
BME280_S32_t t_fine;
BME280_S32_t BME280_compensate_T_int32(BME280_S32_t adc_T)
{
 BME280_S32_t var1, var2, T;
 var1  = ((((adc_T>>3) - ((BME280_S32_t)dig_T1<<1))) * ((BME280_S32_t)dig_T2)) >> 11;
 var2  = (((((adc_T>>4) - ((BME280_S32_t)dig_T1)) * ((adc_T>>4) - ((BME280_S32_t)dig_T1))) >> 12) * ((BME280_S32_t)dig_T3)) >> 14;
 t_fine = var1 + var2;
 T  = (t_fine * 5 + 128) >> 8;
 return T;
}
BME280_U32_t BME280_compensate_P_int64(BME280_S32_t adc_P)
{
 BME280_S64_t var1, var2, p;
 var1 = ((BME280_S64_t)t_fine) - 128000;
 var2 = var1 * var1 * (BME280_S64_t)dig_P6;
 var2 = var2 + ((var1*(BME280_S64_t)dig_P5)<<17);
 var2 = var2 + (((BME280_S64_t)dig_P4)<<35);
 var1 = ((var1 * var1 * (BME280_S64_t)dig_P3)>>8) + ((var1 * (BME280_S64_t)dig_P2)<<12);
 var1 = (((((BME280_S64_t)1)<<47)+var1))*((BME280_S64_t)dig_P1)>>33;
 if (var1 == 0)
 {
  return 0; 
 }
 p = 1048576-adc_P;
 p = (((p<<31)-var2)*3125)/var1;
 var1 = (((BME280_S64_t)dig_P9) * (p>>13) * (p>>13)) >> 25;
 var2 = (((BME280_S64_t)dig_P8) * p) >> 19;
 p = ((p + var1 + var2) >> 8) + (((BME280_S64_t)dig_P7)<<4);
 return (BME280_U32_t)p;
}
BME280_U32_t bme280_compensate_H_int32(BME280_S32_t adc_H)
{
 BME280_S32_t v_x1_u32r;
 v_x1_u32r = (t_fine - ((BME280_S32_t)76800)); 
 v_x1_u32r = (((((adc_H << 14) - (((BME280_S32_t)dig_H4) << 20) - (((BME280_S32_t)dig_H5) *
v_x1_u32r)) + ((BME280_S32_t)16384)) >> 15) * (((((((v_x1_u32r *
((BME280_S32_t)dig_H6)) >> 10) * (((v_x1_u32r * ((BME280_S32_t)dig_H3)) >> 11) +
((BME280_S32_t)32768))) >> 10) + ((BME280_S32_t)2097152)) * ((BME280_S32_t)dig_H2) +
8192) >> 14));
 v_x1_u32r = (v_x1_u32r - (((((v_x1_u32r >> 15) * (v_x1_u32r >> 15)) >> 7) *
((BME280_S32_t)dig_H1)) >> 4));
 v_x1_u32r = (v_x1_u32r < 0 ? 0 : v_x1_u32r);
 v_x1_u32r = (v_x1_u32r > 419430400 ? 419430400 : v_x1_u32r);
 return (BME280_U32_t)(v_x1_u32r>>12);
}
#undef dig_T1
#undef dig_T2
#undef dig_T3
#undef dig_P1
#undef dig_P2
#undef dig_P3
#undef dig_P4
#undef dig_P5
#undef dig_P6
#undef dig_P7
#undef dig_P8
#undef dig_P9
#undef dig_H1
#undef dig_H2
#undef dig_H3
#undef dig_H4
#undef dig_H5
#undef dig_H6
};
// c1 = 26 bytes from 0x88 (0x88..0xA1), c2 = 7 bytes from 0xE1
inline void bme280_parse_calib(const uint8_t *a, const uint8_t *b, Bme280Calib &c) {
  auto u = [&](int i) { return (uint16_t)(a[i] | (a[i + 1] << 8)); };
  c.T1 = u(0); c.T2 = u(2); c.T3 = u(4); c.P1 = u(6); c.P2 = u(8); c.P3 = u(10); c.P4 = u(12); c.P5 = u(14); c.P6 = u(16); c.P7 = u(18); c.P8 = u(20); c.P9 = u(22);
  c.H1 = a[25]; c.H2 = (int16_t)(b[0] | (b[1] << 8)); c.H3 = b[2];
  c.H4 = (int16_t)(((int8_t)b[3] * 16) | (b[4] & 0x0F)); c.H5 = (int16_t)(((int8_t)b[5] * 16) | (b[4] >> 4)); c.H6 = (int8_t)b[6];
}
