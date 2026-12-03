// Emulation checks of the shipped library (generated DeviceX + hand-written wrapper) on the pipeline's fake bus.
// These are NOT datasheet worked examples and do not count for the gate: the expected values are computed from the
// sensitivity tables and temperature formula in RM-MPU-6000A rev 4.0 (PDF pages 30-32).
// Run from the repo root: pnpm tsx hw/generated/MPU6050/test/host.ts
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { hostTestFiles } from "../../../../src/lib/driver/model";
import { spec } from "../provenance/generate";

const lib = resolve("hw/generated/MPU6050/src");
const dir = mkdtempSync(join(tmpdir(), "mpu-host-"));
const plan = hostTestFiles(spec);
for (const f of plan.files) if (f.path !== "test_main.cpp") writeFileSync(join(dir, f.path), f.content);
for (const name of ["DeviceX.h", "DeviceX.cpp", "MPU6050.h", "MPU6050.cpp"]) copyFileSync(join(lib, name), join(dir, name));
const buildModel = plan.files.find((f) => f.path === "test_main.cpp")!.content.match(/static void build_model[\s\S]*?\n}\n/)![0];
const index = (id: string) => spec.measurements.findIndex((m) => m.id === id);

writeFileSync(join(dir, "main.cpp"), `#include <Arduino.h>
#include <Wire.h>
#include <string>
#include "model.h"
#include "MPU6050.h"
${buildModel}
static int failed = 0;
static void check(const char *name, bool ok) { printf("%s %s\\n", ok ? "pass" : "FAIL", name); if (!ok) failed++; }
static void attach(Model &m, uint8_t who, int address) {
  build_model(m); m.regs[0x75].live[0] = who; Wire.reset(); Wire.devices[address] = &m; g_now_us = 60000000ULL;
}
int main() {
  { Wire.reset(); MPU6050 d; check("no device: begin fails", !d.begin()); }
  for (int who : {0x68, 0x70, 0x72, 0x98}) {
    Model m; attach(m, who, 0x68); MPU6050 d; bool ok = d.begin();
    char n[80]; snprintf(n, sizeof n, "WHO_AM_I 0x%02X: begin ok, status %s", who, d.status());
    check(n, ok && d.isClone() == (who != 0x68) && std::string(d.status()) == (who == 0x68 ? "ok" : "clone detected"));
    check("  PWR_MGMT_1 written 0x01 (awake)", m.regs[0x6B].live[0] == 0x01);
  }
  for (int who : {0x00, 0x71, 0xFF}) {
    Model m; attach(m, who, 0x68); MPU6050 d; bool ok = d.begin();
    char n[60]; snprintf(n, sizeof n, "WHO_AM_I 0x%02X: begin fails", who); check(n, !ok);
  }
  { Model m; attach(m, 0x68, 0x69); MPU6050 d; check("address 0x69", d.begin(0x69)); }
  { Model m; attach(m, 0x68, 0x68);
    m.meas[${index("acceleration_x")}].raw = 0x4000; m.meas[${index("acceleration_y")}].raw = 0xC000; m.meas[${index("acceleration_z")}].raw = 0x2000;
    m.meas[${index("temperature")}].raw = 0xFDF7;
    m.meas[${index("angular_velocity_x")}].raw = 13100; m.meas[${index("angular_velocity_y")}].raw = 0xCCD4; m.meas[${index("angular_velocity_z")}].raw = 131;
    m.load(); MPU6050 d; float x, y, z, t; check("begin", d.begin());
    check("accel 1, -1, 0.5 g", d.readAccel(x, y, z) && fabs(x - 1) < 1e-3 && fabs(y + 1) < 1e-3 && fabs(z - 0.5) < 1e-3);
    check("gyro 100, -100, 1 deg/s", d.readGyro(x, y, z) && fabs(x - 100) < 1e-2 && fabs(y + 100) < 1e-2 && fabs(z - 1) < 1e-2);
    check("temperature raw -521 = 35.00 C", d.readTemperature(t) && fabs(t - 35.0) < 0.01);
  }
  printf("%d failed\\n", failed);
  return failed != 0;
}
`);
execFileSync(process.env.HOST_CXX || "g++", ["-std=c++17", "-O1", "-w", "-I", dir, "DeviceX.cpp", "MPU6050.cpp", "main.cpp", "-o", "t"], { cwd: dir, stdio: "inherit" });
execFileSync(join(dir, "t"), { stdio: "inherit" });
