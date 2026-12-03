#include "common.h"
#include <TMP117.h>
TMP117 s; bool ok = false;
void setup() {
  harness_begin("TMP117", 0x48);
  ok = s.begin();  // 0x48 (ADD0 to GND)
  if (!ok) Serial.println("STATUS: no sensor at 0x48: check wiring/pull-ups, ADD0 pin");
}
void loop() {
  float t;
  if (!ok) { ok = s.begin(); if (!ok) Serial.println("STATUS: no sensor at 0x48: check wiring/pull-ups, ADD0 pin"); }
  else if (s.readTemperature(t)) Serial.printf("T=%.3f C\n", t);
  else { Serial.println("STATUS: read failed (sensor at 0x48 stopped answering)"); ok = false; }
  delay(1000);
}
