#include "common.h"
#include <INA219.h>
INA219 s; bool ok = false;
void setup() {
  harness_begin("INA219", 0x40);
  ok = s.begin();  // 0x40 (A0,A1 to GND); generated default calibration 0.1 ohm shunt
  if (!ok) Serial.println("STATUS: no sensor at 0x40: check wiring/pull-ups, A0/A1");
}
void loop() {
  float v, i;
  if (!ok) { ok = s.begin(); if (!ok) Serial.println("STATUS: no sensor at 0x40: check wiring/pull-ups, A0/A1"); }
  else if (s.busVoltage(v) && s.current(i)) Serial.printf("V=%.3f V  I=%.1f mA\n", v, i * 1000.0f);
  else { Serial.println("STATUS: read failed (sensor at 0x40 stopped answering)"); ok = false; }
  delay(1000);
}
