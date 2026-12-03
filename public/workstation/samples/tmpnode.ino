// TMP117 on ESP32-C3-WROOM-02. Wiring per board/tmpnode.kicad_sch:
//   SDA = IO6, SCL = IO7, ALERT = IO10, ADD0 -> GND  => 7-bit address 0x48
#include <Wire.h>
static const uint8_t TMP117_ADDR = 0x48;   // ADD0=GND (copied by hand from the datasheet table)
static const int PIN_SDA = 6, PIN_SCL = 7;
static const uint8_t REG_TEMP = 0x00, REG_CFG = 0x01, REG_ID = 0x0F;

static bool rd16(uint8_t reg, uint16_t &v) {
  Wire.beginTransmission(TMP117_ADDR);
  Wire.write(reg);
  if (Wire.endTransmission(false) != 0) return false;
  if (Wire.requestFrom(TMP117_ADDR, (uint8_t)2) != 2) return false;
  v = ((uint16_t)Wire.read() << 8) | Wire.read();   // MSB first
  return true;
}
void setup() {
  Serial.begin(115200);
  Wire.begin(PIN_SDA, PIN_SCL, 400000);
  uint16_t id;
  if (!rd16(REG_ID, id)) Serial.println("TMP117: no acknowledge at 0x48");
  else Serial.printf("TMP117 id 0x%04X (%s)\n", id, (id & 0x0FFF) == 0x117 ? "ok" : "unexpected");
}
void loop() {
  uint16_t cfg, raw;
  if (rd16(REG_CFG, cfg) && (cfg & 0x2000) && rd16(REG_TEMP, raw))   // Data_Ready
    Serial.printf("%.4f C\n", (int16_t)raw * 0.0078125f);
  delay(1000);
}
