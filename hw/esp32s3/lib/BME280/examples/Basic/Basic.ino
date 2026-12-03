#include <Arduino.h>
#include <BME280.h>
BME280 s;
void setup() { Serial.begin(115200); if (!s.begin()) Serial.println("BME280 not found"); }
void loop() { float t,p,h; if (s.read(t,p,h)) Serial.printf("%.2f C %.2f hPa %.2f %%RH\n", t, p, h); delay(1000); }
