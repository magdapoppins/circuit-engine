// Shared harness for the ESP32-S3 demo. Not generated code.
#pragma once
#include <Arduino.h>
#include <Wire.h>

#ifndef I2C_SDA_PIN
#define I2C_SDA_PIN 8
#endif
#ifndef I2C_SCL_PIN
#define I2C_SCL_PIN 9
#endif

// Start I2C on the documented pins, print banner and the list of devices found.
// Returns true if `expect` answered the scan.
static bool harness_begin(const char *name, uint8_t expect) {
  Serial.begin(115200);
  uint32_t t = millis();
  while (!Serial && millis() - t < 3000) delay(10);  // wait for the USB CDC host
  delay(300);
  Serial.println();
  Serial.println("==============================");
  Serial.printf("Parts Desk hardware demo: %s\n", name);
  Serial.printf("I2C SDA=GPIO%d SCL=GPIO%d 100 kHz\n", I2C_SDA_PIN, I2C_SCL_PIN);
  Serial.println("==============================");
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN, 100000);
  Serial.println("I2C scan:");
  int n = 0; bool hit = false;
  for (uint8_t a = 0x08; a < 0x78; a++) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) {
      Serial.printf("  found 0x%02X", a); n++;
      if (a == 0x68 || a == 0x69) {  // MPU-60x0 family: identify clones via WHO_AM_I (reg 0x75)
        Wire.beginTransmission(a); Wire.write(0x75);
        if (Wire.endTransmission(false) == 0 && Wire.requestFrom((int)a, 1) == 1) {
          uint8_t w = Wire.read();
          const char *k = w == 0x68 ? "MPU6050" : w == 0x70 ? "MPU6500" : w == 0x71 ? "MPU9250" :
                          w == 0x98 ? "clone variant" : w == 0x72 ? "clone variant (0x72)" : "unknown";
          Serial.printf("  WHO_AM_I=0x%02X (%s)", w, k);
        }
      }
      Serial.println();
      if (a == expect) hit = true;
    }
  }
  if (!n) Serial.println("  nothing found: check wiring/pull-ups");
  return hit;
}
