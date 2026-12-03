// TMP1075 on ESP32-C3-WROOM-02: SDA = IO6, SCL = IO7.
#include <Wire.h>
static const uint8_t TMP1075_ADDR = 0x48;   // A2=A1=A0=GND, from the datasheet's address table
static const int PIN_SDA = 6, PIN_SCL = 7;
static const uint8_t REG_TEMP = 0x00;

static bool rd16(uint8_t reg, uint16_t &v) {
  Wire.beginTransmission(TMP1075_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(TMP1075_ADDR, (uint8_t)2) != 2) return false;
  v = ((uint16_t)Wire.read() << 8) | Wire.read();   // MSB first
  return true;
}
void setup() {
  Serial.begin(115200);
  Wire.begin(PIN_SDA, PIN_SCL, 400000);
}
void loop() {
  uint16_t raw;
  if (rd16(REG_TEMP, raw)) Serial.printf("%.4f C\n", ((int16_t)raw >> 4) * 0.0625f);   // 12 bits, left-justified
  else Serial.println("TMP1075: no acknowledge");
  delay(1000);
}
