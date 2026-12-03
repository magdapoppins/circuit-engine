#include <Arduino.h>
#include <TMP117.h>
TMP117 s;
void setup() { Serial.begin(115200); if (!s.begin()) Serial.println("TMP117 not found"); }
void loop() { float t; if (s.readTemperature(t)) Serial.printf("%.4f C\n", t); delay(1000); }
