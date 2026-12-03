#include <Arduino.h>
#include <VEML7700.h>
VEML7700 s;
void setup() { Serial.begin(115200); if (!s.begin()) Serial.println("VEML7700 not found"); }
void loop() { float l; if (s.readLux(l)) Serial.printf("%.2f lx\n", l); delay(1000); }
