#include "common.h"
#include <BME280.h>
BME280 s; bool ok = false; uint8_t addr = 0x76;
static bool tryBegin() {
  // Breakouts ship as 0x76 (SDO low) or 0x77 (SDO high): try both.
  const uint8_t c[2] = {0x76, 0x77};
  for (uint8_t a : c) if (s.begin(a)) { addr = a; return true; }
  return false;
}
void setup() {
  harness_begin("BME280", 0x76);
  ok = tryBegin();
  if (!ok) Serial.println("STATUS: no sensor at 0x76/0x77: check wiring/pull-ups, SDO pin");
  else Serial.printf("sensor at 0x%02X\n", addr);
}
void loop() {
  float t, p, h;
  if (!ok) { ok = tryBegin(); if (!ok) Serial.println("STATUS: no sensor at 0x76/0x77: check wiring/pull-ups, SDO pin"); }
  else if (s.read(t, p, h)) Serial.printf("T=%.2f C  RH=%.1f %%  P=%.1f hPa\n", t, h, p);
  else { Serial.println("STATUS: read failed"); ok = false; }
  delay(1000);
}
