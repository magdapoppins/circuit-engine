#include "common.h"
#include <VEML7700.h>
VEML7700 s; bool ok = false;
void setup() {
  harness_begin("VEML7700", 0x10);
  ok = s.begin();  // fixed address 0x10
  if (!ok) Serial.println("STATUS: no sensor at 0x10: check wiring/pull-ups");
}
void loop() {
  float l;
  if (!ok) { ok = s.begin(); if (!ok) Serial.println("STATUS: no sensor at 0x10: check wiring/pull-ups"); }
  else if (s.readLux(l)) Serial.printf("Light=%.1f lx\n", l);
  else { Serial.println("STATUS: read failed (sensor at 0x10 stopped answering)"); ok = false; }
  delay(1000);
}
