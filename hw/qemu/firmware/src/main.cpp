#include <Arduino.h>
#include <Wire.h>
#include "tmp105.h"

constexpr uint8_t address = 0x48;  // A0 low; deliberately held constant in both boots.
TMP105 sensor(Wire, address);
bool ready = false;

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);
  Serial.println("TMP105 sketch boot");
}

void loop() {
  float temperature;
  if (!ready) {
    // Use a STOP-terminated address probe: Wire queues the no-STOP write used
    // by the generated driver until requestFrom(), which only reports a count.
    Wire.beginTransmission(address);
    uint8_t status = Wire.endTransmission();
    if (status == 2) Serial.println("TMP105 0x48 NACK");
    else if (status != 0) Serial.printf("TMP105 probe error %u\n", status);
    else if (!(ready = sensor.setResolution12bit())) Serial.println("TMP105 config failed");
  }
  if (ready) {
    if (sensor.read(temperature)) Serial.printf("TMP105 T=%.2f C\n", temperature);
    else Serial.println("TMP105 read failed");
  }
  delay(300);
}
