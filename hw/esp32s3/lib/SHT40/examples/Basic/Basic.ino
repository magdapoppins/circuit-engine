#include <Arduino.h>
#include <SHT40.h>
SHT40 s;
void setup() { Serial.begin(115200); if (!s.begin()) Serial.println("SHT40 not found"); }
void loop() { float t,h; if (s.read(t,h)) Serial.printf("%.2f C %.2f %%RH\n", t, h); delay(1000); }
