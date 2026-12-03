#include "common.h"
#include <SHT40.h>
SHT40 s; bool ok = false;
void setup() {
  harness_begin("SHT40", 0x44);
  ok = s.begin();  // generated default address 0x44
  if (!ok) Serial.println("STATUS: no sensor at 0x44: check wiring/pull-ups");
}
void loop() {
  float t, h;
  if (!ok) { ok = s.begin(); if (!ok) Serial.println("STATUS: no sensor at 0x44: check wiring/pull-ups"); }
  else if (s.read(t, h)) Serial.printf("T=%.2f C  RH=%.1f %%\n", t, h);
  else { Serial.println("STATUS: read failed (sensor at 0x44 stopped answering)"); ok = false; }
  delay(1000);
}
