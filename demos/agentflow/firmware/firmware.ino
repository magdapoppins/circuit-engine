#include <Wire.h>

static const uint8_t TMP1075_ADDR = 0x48;
static const uint8_t REG_TEMP = 0x00;

static bool rd16(uint8_t reg, uint16_t &raw) {
  Wire.beginTransmission(TMP1075_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(TMP1075_ADDR, (uint8_t)2) != 2) return false;
  const uint8_t msb = Wire.read();
  const uint8_t lsb = Wire.read();
  raw = ((uint16_t)msb << 8) | lsb;
  return true;
}

void setup() {
  Serial.begin(115200);
  Wire.begin(8,9);
}

void loop() {
  uint16_t raw;
  if (rd16(REG_TEMP, raw)) {
    // Left-justified, 12-bit two's complement; one count is 0.0625 C.
    int counts = raw >> 4;
    if (counts & 0x800) counts -= 0x1000;
    Serial.printf("%.4f C\n", counts * 0.0625f);
  } else {
    Serial.println("TMP1075: no acknowledge");
  }
  delay(1000);
}
