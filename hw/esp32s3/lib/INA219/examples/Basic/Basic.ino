#include <Arduino.h>
#include <INA219.h>
INA219 s;
void setup() { Serial.begin(115200); if (!s.begin()) Serial.println("INA219 not found"); }
void loop() { float v,i; if (s.busVoltage(v) && s.current(i)) Serial.printf("%.3f V %.4f A\n", v, i); delay(1000); }
