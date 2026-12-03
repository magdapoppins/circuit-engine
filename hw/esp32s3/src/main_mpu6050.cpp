#include "common.h"
#if __has_include(<MPU6050.h>)
#include <MPU6050.h>
// Assumed shape, same as the other generated libs: begin(addr, Wire) and a read call.
// Adjust the two calls below to the generated header once lib/MPU6050 exists.
MPU6050 s; bool ok = false;
void setup() {
  harness_begin("MPU6050", 0x68);
  ok = s.begin();
  if (!ok) Serial.println("STATUS: no sensor at 0x68: check wiring/pull-ups, AD0");
}
void loop() {
  float ax, ay, az;
  if (!ok) { ok = s.begin(); if (!ok) Serial.println("STATUS: no sensor at 0x68: check wiring/pull-ups, AD0"); }
  else if (s.readAccel(ax, ay, az)) Serial.printf("ax=%.2f ay=%.2f az=%.2f g\n", ax, ay, az);
  else { Serial.println("STATUS: read failed"); ok = false; }
  delay(1000);
}
#else
void setup() { harness_begin("MPU6050", 0x68); }
void loop() {
  Serial.println("STATUS: generated MPU6050 lib not present yet (expected at lib/MPU6050); scan above only");
  delay(2000);
}
#endif
